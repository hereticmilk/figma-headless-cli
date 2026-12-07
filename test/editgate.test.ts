// Edit gate: the page wrapper holds watched frames during a read; the verdict combines held frames and CDP frames.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GATE_INSTALL, gateVerdict } from "../src/editgate.ts";

class FakeWS {
  static sent: string[] = [];
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(d: string): void {
    FakeWS.sent.push(`${this.url}|${d}`);
  }
}

interface Gate {
  hold(): void;
  end(): { heldMultiplayer: number; held: number; dropped: number };
}

function install(): { gate: Gate; mp: FakeWS; lg: FakeWS; other: FakeWS } {
  const g = globalThis as { WebSocket?: unknown; __figmaCliGate?: unknown };
  const saved = g.WebSocket;
  g.WebSocket = FakeWS;
  FakeWS.sent = [];
  try {
    (0, eval)(GATE_INSTALL);
    return {
      gate: g.__figmaCliGate as Gate,
      mp: new FakeWS("wss://www.figma.com/api/multiplayer/abc"),
      lg: new FakeWS("wss://www.figma.com/api/livegraph"),
      other: new FakeWS("wss://www.figma.com/api/other"),
    };
  } finally {
    g.WebSocket = saved;
  }
}

test("page wrapper: frames pass when not holding", () => {
  const { mp } = install();
  mp.send("edit");
  assert.deepEqual(FakeWS.sent, ["wss://www.figma.com/api/multiplayer/abc|edit"]);
});

test("page wrapper: a held multiplayer frame is dropped; livegraph and other sockets pass while holding", () => {
  const { gate, mp, lg, other } = install();
  gate.hold();
  lg.send("q");
  mp.send("edit");
  other.send("x");
  assert.deepEqual(FakeWS.sent, ["wss://www.figma.com/api/livegraph|q", "wss://www.figma.com/api/other|x"]);
  assert.deepEqual(gate.end(), { heldMultiplayer: 1, held: 1, dropped: 1 });
  assert.deepEqual(FakeWS.sent, ["wss://www.figma.com/api/livegraph|q", "wss://www.figma.com/api/other|x"]);
});

test("page wrapper: drop() empties the hold without sending (time limit path)", () => {
  const { gate, mp } = install();
  gate.hold();
  mp.send("edit");
  assert.equal((gate as unknown as { drop(): number }).drop(), 1);
  assert.deepEqual(FakeWS.sent, []);
  mp.send("later");
  assert.deepEqual(FakeWS.sent, ["wss://www.figma.com/api/multiplayer/abc|later"]);
});

test("verdict: read clean, prevented, leaked; write always clean", () => {
  const none = { heldMultiplayer: 0, held: 0, dropped: 0 };
  const held = { heldMultiplayer: 1, held: 1, dropped: 1 };
  assert.equal(gateVerdict("read", none, 0), "clean");
  assert.equal(gateVerdict("read", held, 0), "prevented");
  assert.equal(gateVerdict("read", none, 2), "leaked");
  assert.equal(gateVerdict("read", held, 1), "leaked");
  assert.equal(gateVerdict("write", held, 3), "clean");
});

test("REST guard: only telemetry and reads pass during a held read", async () => {
  const { restAllowedDuringRead } = await import("../src/editgate.ts");
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/multiplayer/abc/create_savepoint"), false);
  assert.equal(restAllowedDuringRead("PUT", "https://www.figma.com/api/files/abc/meta"), false);
  assert.equal(restAllowedDuringRead("DELETE", "https://www.figma.com/api/comments/1"), false);
  assert.equal(restAllowedDuringRead("GET", "https://www.figma.com/api/files/abc"), true);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/web_logger/metrics_batched"), true);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/figment-proxy/monitor"), true);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/files/AbC123/view"), true);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/files/AbC123/view/extra"), false);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/plugins/batch"), true);
  assert.equal(restAllowedDuringRead("POST", "https://www.figma.com/api/widgets/batch"), true);
});
