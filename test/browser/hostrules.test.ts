// Browser test: needs Google Chrome; not part of `npm test` (the merge check sandbox can not bind the unix socket of
// the Chrome profile lock). Run: npm run test:browser.
// A request to a disallowed host must not leave the browser. Chrome --host-resolver-rules map every host except the
// allowed ones to NOTFOUND, so a redirected request to a foreign host fails in DNS. Control run without the block
// proves that the test server would see the request. Starts headless Chrome with a test profile inside the cache.
import "../isolate.ts";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_HOST_RULES, openSession } from "../../src/browser.ts";
import { toolHome } from "../../src/paths.ts";

async function redirectRun(hostRules: string, allowHost: (h: string) => boolean = () => true): Promise<number> {
  let foreignHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/a") {
      res.writeHead(302, { Location: `http://foreign.test:${(server.address() as AddressInfo).port}/b` });
      res.end();
    } else {
      foreignHits++;
      res.end("foreign");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  // close the server also when the browser launch fails (else the test process hangs).
  const s = await openSession({
    profile: path.join(toolHome(), "profile-hostrules"),
    headless: true,
    hostRules,
    allowHost,
    // This test checks the DNS layer alone; the egress proxy has its own test (test/redirect.test.ts).
    proxy: false,
    allowNavigation: () => true,
  }).catch((e: unknown) => {
    server.close();
    throw e;
  });
  try {
    await s.page.goto(`http://localhost:${port}/a`, { timeout: 10_000 }).catch(() => undefined);
  } finally {
    await s.close().catch(() => undefined);
    server.close();
  }
  return foreignHits;
}

test("control: without the block the redirected request reaches the foreign host", async () => {
  assert.equal(await redirectRun("MAP foreign.test 127.0.0.1"), 1);
});

test("block: with MAP * ~NOTFOUND the redirected request does not leave the browser", async () => {
  assert.equal(await redirectRun("MAP * ~NOTFOUND, EXCLUDE localhost"), 0);
});

test("default rules allow only figma.com and its subdomains", () => {
  assert.equal(DEFAULT_HOST_RULES, "MAP * ~NOTFOUND, EXCLUDE figma.com, EXCLUDE *.figma.com");
});
