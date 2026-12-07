// openSession owns what it opened until it returns: a failure after the launch closes the context.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { openSession } from "../src/browser.ts";
import { testRoot } from "../src/paths.ts";

for (const stage of ["route", "newPage"] as const) {
  test(`openSession: a failure of ${stage} after the launch closes the browser context`, async () => {
    const profile = path.join(testRoot(), `session-open-${stage}-${process.pid}`);
    let closed = 0;
    const context = {
      on: () => undefined,
      route: () => (stage === "route" ? Promise.reject(new Error("route failed")) : Promise.resolve()),
      pages: () => [],
      newPage: () => (stage === "newPage" ? Promise.reject(new Error("newPage failed")) : Promise.resolve({})),
      browser: () => null,
      close: () => (closed++, Promise.resolve()),
    };
    try {
      await assert.rejects(
        openSession({
          profile,
          headless: true,
          proxy: false,
          launcher: (() => Promise.resolve(context)) as unknown as NonNullable<
            Parameters<typeof openSession>[0]["launcher"]
          >,
        }),
        new RegExp(`${stage} failed`),
      );
      assert.equal(closed, 1);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
}

// spike: without the egress proxy (FIGMA_HEADLESS_CLI_EGRESS_PROXY=0 or the
// DNS test), Chrome must not use the proxy of the system: a system proxy resolves names itself, so the host rules of
// the DNS layer would not apply.
test("a headless session without the egress proxy starts Chrome with --no-proxy-server", async () => {
  const profile = path.join(testRoot(), `session-open-noproxy-${process.pid}`);
  let args: string[] = [];
  const context = {
    on: () => undefined,
    route: () => Promise.reject(new Error("stop after the launch")),
    pages: () => [],
    newPage: () => Promise.resolve({}),
    browser: () => null,
    close: () => Promise.resolve(),
  };
  try {
    await assert.rejects(
      openSession({
        profile,
        headless: true,
        proxy: false,
        launcher: ((_p: string, o: { args?: string[] }) => {
          args = o.args ?? [];
          return Promise.resolve(context);
        }) as unknown as NonNullable<Parameters<typeof openSession>[0]["launcher"]>,
      }),
      /stop after the launch/,
    );
    assert.ok(args.includes("--no-proxy-server"), args.join(" "));
    assert.ok(!args.some((a) => a.startsWith("--proxy-server=")));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
