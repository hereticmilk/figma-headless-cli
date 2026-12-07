// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMessage, encodeMessage } from "../src/codec.ts";

void test("codec: Uint8Array and ArrayBuffer survive a JSON trip, nested in objects and arrays", () => {
  const msg = {
    type: "X",
    a: [new Uint8Array([0, 1, 255])],
    b: { c: new Uint8Array([7]).buffer },
    n: 1,
    s: "t",
    z: null,
  };
  const back = decodeMessage(JSON.parse(JSON.stringify(encodeMessage(msg)))) as typeof msg;
  assert.ok(back.a[0] instanceof Uint8Array);
  assert.deepEqual([...(back.a[0] as Uint8Array)], [0, 1, 255]);
  assert.ok(back.b.c instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(back.b.c)], [7]);
  assert.equal(back.n, 1);
  assert.equal(back.s, "t");
  assert.equal(back.z, null);
});

void test("codec: without encode, JSON loses the bytes (the reason for the codec)", () => {
  const plain = JSON.parse(JSON.stringify({ a: new Uint8Array([1, 2]) })) as { a: unknown };
  assert.ok(!(plain.a instanceof Uint8Array));
});

void test("codec: functions and symbols are dropped like a structured clone would refuse them", () => {
  const out = encodeMessage({ f: () => 1, s: Symbol("x"), k: 2 }) as Record<string, unknown>;
  assert.equal(out["f"], undefined);
  assert.equal(out["s"], undefined);
  assert.equal(out["k"], 2);
});

void test("codec: a plain object with the tag key keeps all its fields", () => {
  const msg = {
    r: { __figmaCliBytes: "YQ==", kind: "text", label: "review fixture" },
    e: { "~__figmaCliBytes": "x", "~~__figmaCliBytes": 2 },
    b: new Uint8Array([97]),
  };
  const back = decodeMessage(JSON.parse(JSON.stringify(encodeMessage(msg)))) as Record<string, unknown>;
  assert.deepEqual(back["r"], { __figmaCliBytes: "YQ==", kind: "text", label: "review fixture" });
  assert.deepEqual(back["e"], { "~__figmaCliBytes": "x", "~~__figmaCliBytes": 2 });
  assert.ok(back["b"] instanceof Uint8Array);
  assert.deepEqual([...back["b"]], [97]);
});
