// Browser test: needs Google Chrome; not part of `npm test` (the merge check sandbox can not bind the unix socket of
// the Chrome profile lock). Run: npm run test:browser.
// Integration test: a server redirect from an allowed host to a foreign host is not routed by
// Playwright (types.d.ts:4441), so the request listener must stop the run. Two local hosts: localhost (allowed)
// and 127.0.0.1 (foreign). Starts headless Chrome with a test profile inside <cache>/figma-headless-cli.
import "../isolate.ts";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { openSession } from "../../src/browser.ts";
import { toolHome } from "../../src/paths.ts";

test("a redirect to a foreign host closes the browser and sets NAVIGATION_FAILED", async () => {
  let foreignHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/a") {
      res.writeHead(302, { Location: `http://127.0.0.1:${(server.address() as AddressInfo).port}/b` });
      res.end();
    } else {
      foreignHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>foreign</title>");
    }
  });
  // Dual stack: the proxy may connect to localhost over IPv6.
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  // close the server also when the browser launch fails (else the test process hangs).
  const s = await openSession({
    profile: path.join(toolHome(), "profile-redirect"),
    headless: true,
    // The default host rules would block localhost too; this test is about the listener (127.0.0.1 is an IP literal).
    hostRules: "MAP * ~NOTFOUND, EXCLUDE localhost",
    // Egress proxy: only localhost may connect; the redirect target 127.0.0.1 (an IP literal) must be refused.
    allowHost: (h) => h === "localhost",
    proxy: true, // this test proves the egress proxy: never off by the environment
    allowNavigation: (u) => u === "about:blank" || new URL(u).hostname === "localhost",
  }).catch((e: unknown) => {
    server.close();
    throw e;
  });
  try {
    await s.page.goto(`http://localhost:${port}/a`, { timeout: 10_000 }).catch(() => undefined);
    const f = s.foreignNavigation();
    assert.ok(f !== undefined, "foreign navigation not detected");
    assert.equal(f.code, "NAVIGATION_FAILED");
    assert.deepEqual(f.details, { host: "127.0.0.1" });
    // closed: the egress proxy refuses the IP literal, no request reaches it.
    assert.equal(foreignHits, 0);
  } finally {
    await s.close().catch(() => undefined);
    server.close();
  }
});
