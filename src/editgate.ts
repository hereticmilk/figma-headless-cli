// Edit gate: stops edits of a read script before they reach Figma's servers, and detects any that pass.
// Facts (scratch file, 2026-12-03):
//  - dev script ws-probe.ts: idle 5-10 s and a read script send 0 frames; any node or variable write sends 1-3 frames on
//    /api/multiplayer (variables also on /api/livegraph);
//  - dev script ws-latency.ts: 0-42 ms from the end of page.evaluate to the first multiplayer frame (20 runs);
//  - dev script ws-mainworld.ts: the frames go through WebSocket.prototype.send of the main world (3 calls = 3 CDP frames);
//  - documentchange/nodechange listeners never fire for the page-level `figma` (0 events in 3 s after a write);
//  - page.routeWebSocket on these sockets broke the editor load (Plugin API never ready), so it is not used.
// Layer A (prevention): a wrapper of WebSocket.prototype.send holds multiplayer frames while a read script
//   runs and QUIET_MS after it. Held multiplayer frames mean an edit: all held frames are dropped (the server never gets
//   them) and the tab is closed (the next command opens the file fresh). Else the held frames are sent in order.
// Load first: loadAllPagesAsync and the first sync send request frames over the same socket. Holding them blocks the
//   answers (seen 2026-12-03: a read on the kit hung > 6 min). src/tabs.ts loads all pages without a hold when it
//   opens the tab, and a script that does not end within its time limit gets its held frames dropped. Livegraph frames
//   are not held: figma.teamLibrary reads wait for livegraph answers (seen 2026-12-03: a held read of
//   getAvailableLibraryVariableCollectionsAsync hit the 120 s limit); every node and variable write also sends
//   multiplayer frames (dev script ws-probe.ts), so multiplayer alone marks an edit.
// Layer B (detection): CDP counts multiplayer frames that the page really sent. A frame during a read window means the
//   script went around layer A (for example it restored the original send): READ_VIOLATION with undone false.

export const QUIET_MS = 200;
/** Wait after hold() before the leak counter starts: CDP reports a sent frame some ms after the send. */
export const CDP_DRAIN_MS = 150;

/** Installs the send wrapper once per document. Runs in the page. Returns true. */
export const GATE_INSTALL = `(() => {
  if (globalThis.__figmaCliGate) return true;
  const orig = WebSocket.prototype.send;
  const held = [];
  let holding = false;
  const watched = (ws) => /\\/api\\/multiplayer/.test(String(ws.url));
  WebSocket.prototype.send = function (data) {
    if (holding && watched(this)) { held.push([this, data]); return; }
    return orig.call(this, data);
  };
  Object.defineProperty(globalThis, "__figmaCliGate", { value: Object.freeze({
    hold() { holding = true; held.length = 0; },
    drop() {
      holding = false;
      const n = held.length;
      held.length = 0;
      return n;
    },
    count() {
      const mp = held.filter(([ws]) => /\\/api\\/multiplayer/.test(String(ws.url))).length;
      return { heldMultiplayer: mp, held: held.length, dropped: 0 };
    },
    end() {
      holding = false;
      const mp = held.filter(([ws]) => /\\/api\\/multiplayer/.test(String(ws.url))).length;
      const total = held.length;
      if (mp === 0) for (const [ws, d] of held) orig.call(ws, d);
      held.length = 0;
      return { heldMultiplayer: mp, held: total, dropped: mp > 0 ? total : 0 };
    },
  }), configurable: false, writable: false, enumerable: false });
  return true;
})()`;

export interface GateEnd {
  heldMultiplayer: number;
  held: number;
  dropped: number;
}

export type GateVerdict = "clean" | "prevented" | "leaked";

/**
 * Decision after a script. Read class: held multiplayer frames = prevented edit; multiplayer frames seen by CDP =
 * leaked edit (went around the wrapper). Write class: always clean (frames are the write).
 */
export function gateVerdict(cls: "read" | "write", end: GateEnd, cdpMultiplayerFrames: number): GateVerdict {
  if (cls === "write") return "clean";
  if (cdpMultiplayerFrames > 0) return "leaked";
  if (end.heldMultiplayer > 0) return "prevented";
  return "clean";
}

/** Counts multiplayer frames that the page sends (CDP, passive). */
export class FrameCounter {
  multiplayer = 0;
}

/**
 * REST writes are not seen by the multiplayer hold (saveVersionHistoryAsync sends
 * POST /api/multiplayer/<id>/create_savepoint, dev script rest-probe.ts 2026-12-03). During a held read every non-GET
 * request to www.figma.com/api is aborted before it leaves, except the telemetry that the page sends also when idle
 * or reading (same probe): /api/web_logger/*, /api/figment-proxy/*, /api/files/<id>/view, and the metadata reads
 * /api/plugins/batch, /api/widgets/batch.
 */
export function restAllowedDuringRead(method: string, url: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.hostname !== "www.figma.com" || !u.pathname.startsWith("/api/")) return true;
  // Also POST /api/plugins/batch and /api/widgets/batch: metadata reads that a fresh tab sends (seen 2026-12-03).
  return (
    /^\/api\/(web_logger|figment-proxy)\//.test(u.pathname) ||
    /^\/api\/files\/[A-Za-z0-9]+\/view$/.test(u.pathname) ||
    /^\/api\/(plugins|widgets)\/batch$/.test(u.pathname)
  );
}

/** State of the REST guard of one tab. */
export class RestGuard {
  active = false;
  blocked: string[] = [];
}
