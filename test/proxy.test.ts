// Egress proxy robustness: a client that resets the connection (after a refused CONNECT, or in the middle of a
// tunnel) must not crash the process (seen 2026-12-03: an unhandled ECONNRESET stopped the daemon).
import "./isolate.ts";
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { startEgressProxy } from "../src/proxy.ts";

function rawConnect(port: number, target: string, reset: boolean): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(port, "127.0.0.1", () => {
      c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      if (reset) {
        c.resetAndDestroy();
        resolve("reset");
      }
    });
    let data = "";
    c.on("data", (d) => {
      data += d.toString();
      if (data.includes("\r\n\r\n")) {
        c.destroy();
        resolve(data.split("\r\n")[0] ?? "");
      }
    });
    c.on("error", () => resolve("client error"));
  });
}

test("refused hosts get 403; a client reset does not crash the proxy", async () => {
  const errors: unknown[] = [];
  const onErr = (e: unknown) => errors.push(e);
  process.on("uncaughtException", onErr);
  const p = await startEgressProxy((h) => h === "allowed.test");
  try {
    for (let i = 0; i < 20; i++) await rawConnect(p.port, "evil.example:443", true);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await rawConnect(p.port, "evil.example:443", false), "HTTP/1.1 403 Forbidden");
    assert.ok(p.refused.includes("evil.example"));
    assert.deepEqual(errors, []);
  } finally {
    process.off("uncaughtException", onErr);
    await p.close();
  }
});

test("an allowed CONNECT records its upstream connection (remote and local address, no payload)", async () => {
  const target = net.createServer((s) => s.end());
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const tport = (target.address() as net.AddressInfo).port;
  const p = await startEgressProxy((h) => h === "127.0.0.1");
  try {
    assert.equal(await rawConnect(p.port, `127.0.0.1:${tport}`, false), "HTTP/1.1 200 Connection Established");
    const c = p.connections.at(-1);
    assert.equal(c?.host, "127.0.0.1");
    assert.equal(c?.port, tport);
    assert.equal(c?.remoteAddress, "127.0.0.1");
    assert.equal(typeof c?.localAddress, "string");
  } finally {
    await p.close();
    target.close();
  }
});

test("a CONNECT with a port outside 1-65535 gets 400 and does not crash the process", async () => {
  const errors: unknown[] = [];
  const onErr = (e: unknown) => errors.push(e);
  process.on("uncaughtException", onErr);
  const p = await startEgressProxy((h) => h === "allowed.test");
  try {
    assert.equal(await rawConnect(p.port, "allowed.test:70000", false), "HTTP/1.1 400 Bad Request");
    assert.equal(await rawConnect(p.port, "allowed.test:0", false), "HTTP/1.1 400 Bad Request");
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(errors, []);
  } finally {
    process.off("uncaughtException", onErr);
    await p.close();
  }
});

// An upstream HTTP answer cut after the headers left the answer to the client open.
test("plain HTTP: an upstream answer cut in the body closes the answer to the client", async () => {
  const http = await import("node:http");
  const up = http.createServer((_req, res) => {
    res.writeHead(200, { "content-length": "1000" });
    res.write("0123456789");
    setTimeout(() => res.socket?.destroy(), 50);
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
  const tport = (up.address() as net.AddressInfo).port;
  const p = await startEgressProxy((h) => h === "127.0.0.1");
  let req: import("node:http").ClientRequest | undefined;
  try {
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("still open after 2 s"), 2000);
      req = http.request(
        {
          host: "127.0.0.1",
          port: p.port,
          path: `http://127.0.0.1:${tport}/x`,
          headers: { host: `127.0.0.1:${tport}` },
        },
        (res) => {
          res.on("data", () => undefined);
          res.on("error", () => undefined);
          res.on("close", () => {
            clearTimeout(timer);
            resolve(res.complete ? "complete" : "closed incomplete");
          });
        },
      );
      req.on("error", () => (clearTimeout(timer), resolve("request error")));
      req.end();
    });
    assert.equal(outcome, "closed incomplete");
  } finally {
    req?.destroy();
    up.closeAllConnections();
    await p.close();
    await new Promise((r) => up.close(r));
  }
});
