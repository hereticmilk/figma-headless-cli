// One HTTP error model for request bodies: invalid JSON, a
// body that is not a JSON object and a body larger than 20 MiB give USAGE (HTTP 400) with a JSON envelope.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MAX_BODY_BYTES, httpStatusFor, parseBody, readBody } from "../src/daemon.ts";

const buf = (s: string) => [Buffer.from(s, "utf8")];

test("parseBody: an empty body is {}, a JSON object is the body", () => {
  assert.deepEqual(parseBody([], false), {});
  assert.deepEqual(parseBody(buf('{"url":"u"}'), false), { url: "u" });
});

test("parseBody: invalid JSON, an array, a primitive, null and an oversized body are USAGE (HTTP 400)", () => {
  for (const [chunks, big, re] of [
    [buf("{not json"), false, /not JSON/],
    [buf("[1,2]"), false, /JSON object/],
    [buf('"text"'), false, /JSON object/],
    [buf("null"), false, /JSON object/],
    [buf("{}"), true, /20 MiB/],
  ] as const) {
    assert.throws(
      () => parseBody([...chunks], big),
      (e: unknown) => (e as { code?: string }).code === "USAGE" && re.test((e as Error).message),
    );
  }
  assert.equal(httpStatusFor("USAGE"), 400);
});

test("parseBody: a body that is not UTF-8 is USAGE", () => {
  const latin1 = Buffer.from('{"name":"café"}', "latin1");
  assert.throws(
    () => parseBody([latin1], false),
    (e: unknown) => (e as { code?: string }).code === "USAGE" && /UTF-8/.test((e as Error).message),
  );
});

test("readBody: an oversized body is answered at once with 400, also when the client sends the rest slowly", async () => {
  const server = http.createServer((req, res) => {
    void readBody(req).then((b) => {
      res.writeHead(b.tooBig ? 400 : 200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ tooBig: b.tooBig }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/x" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.write(Buffer.alloc(MAX_BODY_BYTES + 1, 32));
      // The rest comes much later: the answer must not wait for it.
      setTimeout(() => req.destroy(), 5000);
    });
    assert.equal(status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("readBody: a Content-Length over the limit is answered before any body byte", async () => {
  const server = http.createServer((req, res) => {
    void readBody(req).then((b) => {
      res.writeHead(b.tooBig ? 400 : 200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ tooBig: b.tooBig }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/x",
          headers: { "content-length": String(MAX_BODY_BYTES + 1) },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      // Headers only, no body byte (with 1 KiB of body a check in the data handler also passed).
      req.flushHeaders();
      setTimeout(() => req.destroy(), 5000);
    });
    assert.equal(status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
