// The five UI gate specs with a fake page and fake readers (gateIo): the confirm refuses a
// changed fact before the version and the click, and done is true only when the result check passes.
import assert from "node:assert/strict";
import test from "node:test";
import "./isolate.ts";
import { CliFailure } from "../src/errors.ts";
import { assertSameBind, paramsHash } from "../src/policy.ts";
import { versionTitle } from "../src/versioning.ts";
import type { LibraryAsset, RemoteAsset } from "../src/gate-check.ts";

const { GATE_SPECS, UI_OPS, UI_OPS_2, gateIo } = await import("../src/ui-ops.ts");
type Spec = (typeof GATE_SPECS)[string];

/** A fake page: controls exist when present(role, name) > 0; clicks are recorded with their names. */
function fakePage(st: {
  present: (role: string, name: string) => number;
  clicks: string[];
  text?: () => string;
  snapshot?: () => string;
  branchDialogTimeout?: boolean;
  branchButtonTimeout?: boolean;
  branchLabelTimeout?: boolean;
  url?: string | (() => string);
  /** Text of a dialog. The publish check reads it even with a token. */
  dialog?: () => string | Promise<string>;
  menuCount?: () => number;
  publishMenuName?: () => Promise<string>;
}) {
  const loc = (role: string, name: string): Record<string, unknown> => {
    const self: Record<string, unknown> = {
      count: () => Promise.resolve(name === "Edit file menu" && st.menuCount ? st.menuCount() : st.present(role, name)),
      first: () => self,
      last: () => self,
      filter: () => self,
      click: () =>
        st.branchButtonTimeout === true && role === "button" && name === "/^\\d+ branch(es)?$/"
          ? Promise.reject(new Error("branch button timeout"))
          : (st.clicks.push(name), Promise.resolve()),
      evaluate: () => {
        if (role === "dialog" && st.dialog !== undefined) return Promise.resolve(st.dialog());
        if (name === "Publish library…" && st.publishMenuName !== undefined) return st.publishMenuName();
        return Promise.resolve(name);
      },
      isEnabled: () => Promise.resolve(true),
      isChecked: () => Promise.resolve(false),
      getAttribute: () => Promise.resolve(null),
      innerText: () => Promise.resolve(st.text?.() ?? ""),
      fill: () => Promise.resolve(),
      textContent: () =>
        st.branchLabelTimeout === true && role === "button" && name === "/^\\d+ branch(es)?$/"
          ? Promise.reject(new Error("branch label timeout"))
          : Promise.resolve("1 branch"),
      waitFor: () =>
        st.branchDialogTimeout === true && role === "dialog" && name === "Branches"
          ? Promise.reject(new Error("branch dialog timeout"))
          : Promise.resolve(),
      ariaSnapshot: () => Promise.resolve(st.snapshot?.() ?? ""),
      boundingBox: () => Promise.resolve({ x: 0, y: 0, width: 1, height: 1 }),
      getByRole: (r: string, o?: { name?: string | RegExp }) => loc(r, String(o?.name ?? "")),
      locator: () => loc("locator", ""),
    };
    return self;
  };
  return {
    getByRole: (r: string, o?: { name?: string | RegExp }) => loc(r, String(o?.name ?? "")),
    locator: () => loc("locator", ""),
    keyboard: { press: () => Promise.resolve() },
    on: () => undefined,
    off: () => undefined,
    mouse: { click: () => Promise.resolve() },
    waitForTimeout: () => Promise.resolve(),
    url: () =>
      typeof st.url === "function" ? st.url() : (st.url ?? "https://www.figma.com/design/FileKey000000000000001/x"),
    isClosed: () => false,
  };
}

/** Runs plan, then confirm with the real bind check of runGate (assertSameBind on the plan bind). */
async function planThenConfirm(
  spec: Spec,
  tab: unknown,
  input: Record<string, unknown>,
  between: () => void,
  ctx?: unknown,
  save: () => string | void = () => undefined,
) {
  const p = await spec.plan(tab as never, input, ctx as never);
  const rec = { bindHash: paramsHash(p.bind) };
  between();
  const order: string[] = [];
  const r = await spec.confirm(
    tab as never,
    input,
    (cur) => assertSameBind(rec, cur),
    () => {
      order.push("version");
      return Promise.resolve(save());
    },
    ctx as never,
  );
  return { p, r, order };
}

/** A fake clock: sleep advances it, no real wait. */
const fakeTiming = (timeoutMs: number) => () => {
  let t = 0;
  return { timeoutMs, intervalMs: 5, now: () => t, sleep: (ms: number) => ((t += ms), Promise.resolve()) };
};
const fastTiming = fakeTiming(20);

/** Replaces gateIo fields for one test. */
async function withIo(patch: Partial<typeof gateIo>, fn: () => Promise<void>): Promise<void> {
  const saved = { ...gateIo };
  Object.assign(
    gateIo,
    {
      verifyTiming: fastTiming,
      // The result check of an unpublish reads statuses only; the tests give one reader for both.
      readStatuses: (tab: Parameters<typeof gateIo.readStatuses>[0]) => gateIo.readAssets(tab),
      readDigest: () => Promise.resolve({ digest: "x", pages: 1, nodes: 1, styles: 0, variables: 0 }),
      withFreshBranch: ((tab, _url, use) => use(tab)) satisfies typeof gateIo.withFreshBranch,
      // REST defaults: a token, no published components or styles, no active branches, no journaled variables.
      token: () => "t",
      restPublished: () => Promise.resolve([]),
      restBranches: () => Promise.resolve([]),
      journaledVariables: () => undefined,
      variablesDigest: () => Promise.resolve("vars-x"),
      journaledVariableIds: () => undefined,
      variableIdsDigest: () => Promise.resolve("ids-x"),
      // Figma ended the publish at once (the tests below give their own runs).
      publishWait: () => Promise.resolve({ end: "finished" as const, ms: 0, last: "idle" }),
    },
    patch,
  );
  try {
    await fn();
  } finally {
    Object.assign(gateIo, saved);
  }
}

const asset = (id: string, status: LibraryAsset["status"], digest = "d"): LibraryAsset => ({
  kind: "component",
  id,
  name: `c${id}`,
  status,
  hidden: false,
  digest,
});

const tabOf = (page: unknown, key = "FileKey000000000000001") => ({ key, page, info: { fileName: "f" } });

// ---------- library.publish ----------

test("publish: an edit of a CHANGED component between plan and confirm refuses before the version and the click", async () => {
  const dlg = "Publish library Changes";
  let assets = [asset("1", "CHANGED", "w100")];
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  await withIo({ readAssets: () => Promise.resolve(assets) }, async () => {
    await assert.rejects(
      planThenConfirm(GATE_SPECS["library.publish"]!, tabOf(page), {}, () => {
        assets = [asset("1", "CHANGED", "w104")];
      }),
      { code: "CONFIRM_INVALID" },
    );
  });
  assert.ok(!clicks.includes("Publish"), "Publish must not be clicked");
});

test("publish: done only when each planned asset is CURRENT with the planned digest", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  // The effect of "Publish" depends on the run: refused (still CHANGED), published, or published other content.
  let effect: LibraryAsset[] = [asset("1", "CHANGED")];
  const published = () => clicks.filter((c) => c === "Publish").length;
  let seen = 0;
  await withIo(
    {
      readAssets: () => Promise.resolve(published() > seen ? effect : [asset("1", "CHANGED")]),
      publishDialogState: () => Promise.resolve("clean" as const),
    },
    async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const run = async () => {
        const r = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
        seen = published();
        return r;
      };
      const bad = await run();
      assert.equal(bad.r.done, false);
      assert.match(bad.r.notes.join(" "), /NOT verified/);
      assert.deepEqual(bad.order, ["version"]);
      effect = [asset("1", "CURRENT", "other")];
      const other = await run();
      assert.equal(other.r.done, false);
      assert.match(other.r.notes.join(" "), /content changed after the plan/);
      effect = [asset("1", "CURRENT")];
      const good = await run();
      assert.equal(good.r.done, true);
    },
  );
  assert.equal(clicks.filter((c) => c === "Publish").length, 3);
});

test("publish: an edit during the version save refuses before the click", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  let assets = [asset("1", "CHANGED", "w100")];
  await withIo({ readAssets: () => Promise.resolve(assets) }, async () => {
    const spec = GATE_SPECS["library.publish"]!;
    const p = await spec.plan(tabOf(page) as never, {});
    const rec = { bindHash: paramsHash(p.bind) };
    await assert.rejects(
      spec.confirm(
        tabOf(page) as never,
        {},
        (c) => assertSameBind(rec, c),
        () => {
          assets = [asset("1", "CHANGED", "w120")];
          return Promise.resolve();
        },
      ),
      { code: "CONFIRM_INVALID" },
    );
  });
  assert.ok(!clicks.includes("Publish"));
});

// Live 2026-12-08 (Design Kit, test library of 120 sets): after the click Figma assembles the publish in the dialog and
// then counts the assets ("Publishing library <n> / <m>"). The confirm read the assets for 120 s, then the tab closed;
// on the kit the dialog still showed "Assembling" and nothing was published. The confirm must wait for the end of the
// publish before the result check.
test("publish: the confirm waits until Figma ends the publish, then checks the result", async () => {
  const { waitPublishEnd } = await import("../src/ui-ops.ts");
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  // Figma: after the click, 100 reads of "Assembling", 100 reads of the counter, then nothing.
  // The assets are CURRENT only after the end.
  let reads = 0;
  const ended = () => reads > 200;
  const sample = () => {
    reads++;
    if (reads <= 100) return Promise.resolve({ dialog: true, dialogBusy: true });
    if (reads <= 200)
      return Promise.resolve({ dialog: false, dialogBusy: false, progress: `Publishing library ${reads - 100} / 100` });
    return Promise.resolve({ dialog: false, dialogBusy: false });
  };
  let t = 0;
  const order: string[] = [];
  await withIo(
    {
      readAssets: () => {
        if (clicks.includes("Publish")) order.push(ended() ? "read after the end" : "read before the end");
        return Promise.resolve([asset("1", clicks.includes("Publish") && ended() ? "CURRENT" : "CHANGED")]);
      },
      publishDialogState: () => Promise.resolve("clean" as const),
      publishWait: (_tab, notes) =>
        waitPublishEnd(
          sample,
          {
            ...gateIo.publishWaitTiming(),
            now: () => t,
            sleep: (ms) => ((t += ms), Promise.resolve()),
          },
          notes,
        ),
    },
    async () => {
      const { r } = await planThenConfirm(GATE_SPECS["library.publish"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.done, true, r.notes.join(" | "));
      assert.match(r.notes.join(" | "), /Figma ended the publish after \d+ s/);
    },
  );
  assert.ok(!order.includes("read before the end"), order.join(", "));
  assert.equal(gateIo.publishWaitTiming().limitMs, (await import("../src/deadline.ts")).PUBLISH_WAIT_MS);
});

// Live 2026-12-08 (test library, 240 sets): Figma ended the publish after 782 s, but the publishing tab still showed 19
// sets CHANGED for the 120 s of the check; a new tab at once showed all CURRENT. The check opens the file again.
test("publish: stale statuses in the publishing tab: the check opens the file again and reads there", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const fresh = { ...tabOf(page), fresh: true };
  const dialogTabs: unknown[] = [];
  let reopened = 0;
  await withIo(
    {
      readAssets: (t) =>
        Promise.resolve([
          asset("1", clicks.includes("Publish") && (t as { fresh?: boolean }).fresh === true ? "CURRENT" : "CHANGED"),
        ]),
      publishDialogState: (t) => (dialogTabs.push(t), Promise.resolve("clean" as const)),
      recheckTab: (_tab, _url, fn) => (reopened++, fn(fresh as never)),
    },
    async () => {
      const { r } = await planThenConfirm(
        GATE_SPECS["library.publish"]!,
        tabOf(page),
        { url: "https://www.figma.com/design/FileKey000000000000001/x" },
        () => undefined,
        {},
      );
      assert.equal(r.done, true, r.notes.join(" | "));
      assert.match(r.notes.join(" | "), /opened again for the check/);
    },
  );
  assert.equal(reopened, 1);
  // The dialog check after the publish runs in the new tab.
  assert.deepEqual(dialogTabs, [fresh]);
});

test("publish: a refused reopen keeps the result of the first check and closes nothing it did not open", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  await withIo(
    {
      readAssets: () => Promise.resolve([asset("1", "CHANGED")]),
      recheckTab: () => Promise.reject(new CliFailure("BUSY", "navigation rate guard")),
    },
    async () => {
      const { r } = await planThenConfirm(
        GATE_SPECS["library.publish"]!,
        tabOf(page),
        { url: "https://www.figma.com/design/FileKey000000000000001/x" },
        () => undefined,
        {},
      );
      assert.equal(r.done, false);
      assert.deepEqual((r.verify as { notDone?: string[] }).notDone, ['component "c1": CHANGED']);
      assert.match(r.notes.join(" | "), /opening the file again failed: .*navigation rate guard/);
    },
  );
});

test("publish: a second check that does not open in time keeps the first result", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  await withIo(
    {
      readAssets: () => Promise.resolve([asset("1", "CHANGED")]),
      // A hung Chrome: the new tab never opens.
      recheckTab: () => new Promise<never>(() => undefined),
      publishRecheckMs: () => 20,
    },
    async () => {
      const { r } = await planThenConfirm(
        GATE_SPECS["library.publish"]!,
        tabOf(page),
        { url: "https://www.figma.com/design/FileKey000000000000001/x" },
        () => undefined,
        {},
      );
      assert.equal(r.done, false);
      assert.deepEqual((r.verify as { notDone?: string[] }).notDone, ['component "c1": CHANGED']);
      assert.match(r.notes.join(" | "), /second check failed: .*TIMEOUT/);
    },
  );
});

test("publish: a crash of the tab after the click ends the wait at once", async () => {
  const out = await gateIo.publishWait(tabOf({ isClosed: () => false }) as never, [], () => true);
  assert.equal(out.end, "tab closed");
});

// a second-check tab in the shared tab cache could reach the next command and then be closed under
// it. The second check uses its own tabs (recheckTab, Tabs.closeAll), never the shared cache (reopenRead).
test("publish: the second check does not use the shared tab cache", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const fresh = { ...tabOf(page), fresh: true };
  let shared = 0;
  let own = 0;
  await withIo(
    {
      readAssets: (t) =>
        Promise.resolve([asset("1", (t as { fresh?: boolean }).fresh === true ? "CURRENT" : "CHANGED")]),
      publishDialogState: () => Promise.resolve("clean" as const),
      reopenRead: () => (shared++, Promise.reject(new Error("shared tab cache"))),
      recheckTab: (_tab, _url, fn) => (own++, fn(fresh as never)),
    },
    async () => {
      const { r } = await planThenConfirm(
        GATE_SPECS["library.publish"]!,
        tabOf(page),
        { url: "https://www.figma.com/design/FileKey000000000000001/x" },
        () => undefined,
        {},
      );
      assert.equal(r.done, true, r.notes.join(" | "));
    },
  );
  assert.deepEqual([shared, own], [0, 1]);
});

test("publish: the crash listener is in place before the click and is removed after the wait", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const base = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const listeners = new Set<() => void>();
  const page = {
    ...base,
    on: (_ev: string, cb: () => void) => void listeners.add(cb),
    off: (_ev: string, cb: () => void) => void listeners.delete(cb),
  };
  let crashedAtWait: boolean | undefined;
  // The renderer crashes during the click on "Publish" (before the click answers).
  clicks.push = (...names: string[]) => {
    if (names.includes("Publish")) for (const cb of listeners) cb();
    return Array.prototype.push.apply(clicks, names);
  };
  await withIo(
    {
      readAssets: () => Promise.resolve([asset("1", "CHANGED")]),
      publishWait: (_tab, _notes, crashed) => {
        crashedAtWait = crashed();
        return Promise.resolve({ end: "tab closed" as const, ms: 0, last: "" });
      },
    },
    async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      const rec = { bindHash: paramsHash(p.bind) };
      const r = await spec.confirm(
        tabOf(page) as never,
        {},
        (c) => assertSameBind(rec, c),
        () => Promise.resolve(),
      );
      assert.equal(r.done, false);
    },
  );
  assert.equal(crashedAtWait, true);
  assert.equal(listeners.size, 0);
});

test("publish: a publish that does not end in Figma is not done, and the answer says that a part can be published", async () => {
  const dlg = "Publish library Changes";
  for (const end of ["timeout", "stalled", "not started"] as const) {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
    let dialogChecks = 0;
    await withIo(
      {
        readAssets: () => Promise.resolve([asset("1", "CHANGED")]),
        publishDialogState: () => (dialogChecks++, Promise.resolve("clean" as const)),
        publishWait: () => Promise.resolve({ end, ms: 7_200_000, last: 'toast "Publishing library 5 / 9"' }),
      },
      async () => {
        const { r } = await planThenConfirm(GATE_SPECS["library.publish"]!, tabOf(page), {}, () => undefined);
        assert.equal(r.done, false, end);
        assert.equal((r.verify as { run?: string }).run, end);
        assert.deepEqual((r.verify as { notDone?: string[] }).notDone, ['component "c1": CHANGED']);
        assert.match(r.notes.join(" | "), /did not end in Figma .*a part of the assets can be published/);
      },
    );
    assert.ok(clicks.includes("Publish"));
    // No second dialog open on the page while the publish may still run.
    assert.equal(dialogChecks, 0);
  }
});

// ---------- library.unpublish ----------

test("unpublish: a component published after the plan refuses the confirm; done only when all UNPUBLISHED", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let assets = [asset("1", "CURRENT")];
  const spec = GATE_SPECS["library.unpublish"]!;
  await withIo({ readAssets: () => Promise.resolve(assets) }, async () => {
    await assert.rejects(
      planThenConfirm(spec, tabOf(page), {}, () => {
        assets = [asset("1", "CURRENT"), asset("2", "CURRENT")];
      }),
      { code: "CONFIRM_INVALID" },
    );
    assert.ok(!clicks.includes("Remove"));
    // Same facts, but the file stays published after "Remove": done false.
    assets = [asset("1", "CURRENT")];
    const r = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
    assert.equal(r.r.done, false);
    assert.ok(clicks.includes("Remove"));
  });
});

// ---------- library.acceptUpdates ----------

const UPDATES = `- tabpanel "Updates":
  - heading "Updates from Lib" [level=2]
  - button "Update instances of Button"
  - button "Update all"`;

test("acceptUpdates: a new library publish of the same item between plan and confirm refuses", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, snapshot: () => UPDATES });
  const remote: RemoteAsset[] = [{ kind: "component", key: "k1", name: "Button", digest: "a" }];
  let at = "2026-12-04T10:00:00Z";
  await withIo(
    {
      token: () => "t",
      readRemote: () =>
        Promise.resolve({ assets: remote, doc: { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 } }),
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, at])),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["library.acceptUpdates"]!, tabOf(page), {}, () => {
          at = "2026-12-04T10:05:00Z";
        }),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Update all"));
});

test("acceptUpdates: done only when the remote asset of each item is still in the file and changed", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, snapshot: () => UPDATES });
  const before: RemoteAsset[] = [{ kind: "component", key: "k1", name: "Button", digest: "a" }];
  let effect: RemoteAsset[] = before;
  let seen = 0;
  const updated = () => clicks.filter((c) => c === "Update all").length;
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  await withIo(
    {
      token: () => "t",
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"])),
      readRemote: () => Promise.resolve({ assets: updated() > seen ? effect : before, doc }),
    },
    async () => {
      const spec = GATE_SPECS["library.acceptUpdates"]!;
      const run = async () => {
        const r = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
        seen = updated();
        return r.r;
      };
      assert.equal((await run()).done, false);
      effect = [];
      const gone = await run();
      assert.equal(gone.done, false);
      assert.match(gone.notes.join(" "), /not in the file after the click/);
      effect = [{ ...before[0]!, digest: "b" }];
      assert.equal((await run()).done, true);
    },
  );
});

test("acceptUpdates: no token, or an item with two same-name components: not possible", async () => {
  const acceptClicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks: acceptClicks, snapshot: () => UPDATES });
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  const two: RemoteAsset[] = [
    { kind: "component", key: "libA", name: "Button", digest: "a" },
    { kind: "component", key: "libB", name: "Button", digest: "b" },
  ];
  await withIo(
    {
      token: () => undefined,
      readRemote: () => Promise.resolve({ assets: two, doc }),
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"])),
    },
    async () => {
      const spec = GATE_SPECS["library.acceptUpdates"]!;
      // No token: no page way proves the library
      // revision before the click, so the plan refuses with NEEDS_TOKEN (no code, no click).
      await assert.rejects(spec.plan(tabOf(page) as never, {}), { code: "NEEDS_TOKEN" });
      assert.deepEqual(acceptClicks, []);
      gateIo.token = () => "t";
      const p = await spec.plan(tabOf(page) as never, {});
      assert.equal(p.possible, false);
      assert.match(p.notes.join(" "), /ambiguous/);
    },
  );
});

// ---------- branch.merge ----------

const MAIN = "MainKey000000000000001";
const BRANCH = "BranchKey00000000000001";
const branchUrl = `https://www.figma.com/design/${MAIN}/branch/${BRANCH}/x`;
const REVIEW =
  "Branch review\nbot scratch branch · 1 change\n❖ Page 1\nEdited\nframe A\nYou are able to merge this branch.";

test("branch list reads REST when the count button is missing or its dialog fails to open", async () => {
  for (const failure of ["missing-button", "label-timeout", "button-timeout", "dialog-timeout"]) {
    const mainUrl = `https://www.figma.com/design/${MAIN}/`;
    const page = fakePage({
      present: (role, name) =>
        role === "button" && name === "/^\\d+ branch(es)?$/" && failure !== "missing-button" ? 1 : 0,
      clicks: [],
      url: mainUrl,
      branchDialogTimeout: failure === "dialog-timeout",
      branchLabelTimeout: failure === "label-timeout",
      branchButtonTimeout: failure === "button-timeout",
    });
    let requests = 0;
    await withIo(
      {
        fetchJson: (url) => {
          requests++;
          assert.match(url, /branch_data=true/);
          return Promise.resolve({ branches: [{ name: "Scratch branch", key: BRANCH }] });
        },
      },
      async () => {
        const op = UI_OPS.find(({ id }) => id === "branch.list");
        assert.ok(op);
        const tab = { ...tabOf(page, MAIN), info: { fileName: "Main" }, frames: { multiplayer: 0 } };
        const ctx = {
          tabs: {
            run: async (_url: string, _time: number, fn: (tab: unknown) => Promise<unknown>) => ({
              value: await fn(tab),
              warm: true,
              multiplayerFrames: 0,
              queuedMs: 0,
            }),
          },
        };
        const result = await op.run(ctx as never, { url: mainUrl });
        assert.deepEqual((result.data as { branches: { name: string }[] }).branches, [{ name: "Scratch branch" }]);
        assert.equal(requests, 1);
      },
    );
  }
});

function mergeCtx(mainDigest: () => string) {
  return {
    tabs: {
      run: (_url: string, _t: number, fn: (t: unknown) => Promise<unknown>) =>
        fn({ key: MAIN, main: true }).then((value) => ({ value })),
    },
    _main: mainDigest,
  };
}

test("merge: a branch edit that the review list does not show refuses the confirm", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, text: () => REVIEW, url: branchUrl });
  let branch = "b1";
  const ctx = mergeCtx(() => "m1");
  await withIo(
    {
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({ digest: t.main === true ? "m1" : branch, pages: 1, nodes: 1, styles: 0, variables: 0 }),
    } as never,
    async () => {
      await assert.rejects(
        planThenConfirm(
          GATE_SPECS["branch.merge"]!,
          tabOf(page, BRANCH),
          {},
          () => {
            branch = "b2";
          },
          ctx,
        ),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Merge branch"));
});

test("merge: verifies the branch in a separate editor read when review mode hides the main component", async () => {
  for (const edited of ["unchanged", "branch", "main"]) {
    const clicks: string[] = [];
    let saved = false;
    let branchReads = 0;
    const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
    const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
    await withIo(
      {
        readDigest: (t) => {
          const properties = t as unknown as { main?: boolean; editor?: boolean };
          if (properties.editor === true) return doc(edited === "branch" ? "b2" : "b1");
          if (properties.main !== true) return doc(saved ? "review-hides-main-component" : "b1");
          return doc(clicks.includes("Merge branch") ? "b1" : branchReads > 0 && edited === "main" ? "m2" : "m1");
        },
        withFreshBranch: (tab, sourceUrl, use) => {
          assert.equal(sourceUrl, branchUrl);
          assert.equal(saved, true);
          assert.ok(!clicks.includes("Merge branch"));
          branchReads++;
          return use({ ...tab, editor: true } as typeof tab);
        },
      },
      async () => {
        const run = planThenConfirm(
          GATE_SPECS["branch.merge"]!,
          tabOf(page, BRANCH),
          {},
          () => undefined,
          mergeCtx(() => ""),
          () => {
            saved = true;
          },
        );
        if (edited !== "unchanged") {
          await assert.rejects(run, { code: "CONFIRM_INVALID" });
          assert.ok(!clicks.includes("Merge branch"));
        } else {
          assert.equal((await run).r.done, true);
          assert.equal(clicks.filter((name) => name === "Merge branch").length, 1);
        }
        assert.equal(branchReads, 1);
      },
    );
  }
});

// Release the branch digest read in the fresh editor can take
// minutes; an edit of the main file during that read passed, because the main digest was read before it. The main
// digest is read last, just before the click.
test("a main edit during the branch digest read refuses the merge", async () => {
  const clicks: string[] = [];
  let saved = false;
  let mainEdited = false;
  const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
  const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
  await withIo(
    {
      readDigest: (t) => {
        const p = t as unknown as { main?: boolean; editor?: boolean };
        if (p.editor === true) {
          mainEdited = true; // a co-author edits the main file while the branch digest is read
          return doc("b1");
        }
        if (p.main !== true) return doc(saved ? "review-hides-main-component" : "b1");
        return doc(mainEdited ? "m2" : "m1");
      },
      withFreshBranch: (tab, _u, use) => use({ ...tab, editor: true } as typeof tab),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(
          GATE_SPECS["branch.merge"]!,
          tabOf(page, BRANCH),
          {},
          () => undefined,
          mergeCtx(() => ""),
          () => {
            saved = true;
          },
        ),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Merge branch"));
});

// Same record, regression: the plan parsed the first 20 000 characters of the review text, the confirm parsed all of
// it, so a long list of changes never matched. Plan and confirm parse the same full text.
test("a review text over 20 000 characters merges", async () => {
  const cards = Array.from({ length: 300 }, (_, i) => `Edited\nframe ${String(i).padStart(3, "0")} ${"x".repeat(70)}`);
  const long = `Branch review\nbot scratch branch · 300 changes\n❖ Page 1\n${cards.join("\n")}\nYou are able to merge this branch.`;
  assert.ok(long.length > 20000);
  const clicks: string[] = [];
  const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
  const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => long, url: branchUrl });
  await withIo(
    {
      readDigest: (t) => {
        const p = t as unknown as { main?: boolean; editor?: boolean };
        if (p.editor === true || p.main !== true) return doc("b1");
        return doc(clicks.includes("Merge branch") ? "b1" : "m1");
      },
      withFreshBranch: (tab, _u, use) => use({ ...tab, editor: true } as typeof tab),
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(r.p.counts?.["changes"], 300);
      assert.equal(clicks.filter((n) => n === "Merge branch").length, 1);
    },
  );
});

// The update prompt in the branch review text is
// at the top of the review; a layer named like it after 20 000 characters is a change card, not the prompt.
test("a layer name late in a long list is not the update prompt", async () => {
  const cards = Array.from({ length: 300 }, (_, i) => `Edited\nframe ${String(i).padStart(3, "0")} ${"x".repeat(70)}`);
  const long = `Branch review\nbot scratch branch · 301 changes\n❖ Page 1\n${cards.join("\n")}\nEdited\nUpdate branch button\nYou are able to merge this branch.`;
  const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
  const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks: [], text: () => long, url: branchUrl });
  await withIo(
    {
      readDigest: (t) => doc((t as unknown as { main?: boolean }).main === true ? "m1" : "b1"),
      withFreshBranch: (tab, _u, use) => use({ ...tab, editor: true } as typeof tab),
    },
    async () => {
      const p = await GATE_SPECS["branch.merge"]!.plan(tabOf(page, BRANCH) as never, {}, mergeCtx(() => "") as never);
      assert.equal(p.counts?.["changes"], 301);
    },
  );
});

test("merge: equal digests of branch and main: not possible (the result could not be verified)", async () => {
  const page = fakePage({ present: () => 1, clicks: [], text: () => REVIEW, url: branchUrl });
  await withIo(
    { readDigest: () => Promise.resolve({ digest: "same", pages: 1, nodes: 1, styles: 0, variables: 0 }) },
    async () => {
      const p = await GATE_SPECS["branch.merge"]!.plan(tabOf(page, BRANCH) as never, {}, mergeCtx(() => "") as never);
      assert.equal(p.possible, false);
    },
  );
});

test("merge: a late second dialog is clicked, and done waits for the main file to reach the branch digest", async () => {
  const clicks: string[] = [];
  let reads = 0;
  let merged = false;
  const page = fakePage({
    // The second dialog "Merge" shows only from the third main read on (later than any fixed wait).
    present: (role, name) => (name === "Merge" ? (reads >= 3 && !clicks.includes("Merge") ? 1 : 0) : 1),
    clicks,
    text: () => REVIEW,
    url: branchUrl,
  });
  await withIo(
    {
      readDigest: (t: { main?: boolean }) => {
        if (t.main === true) {
          reads++;
          merged = merged || clicks.includes("Merge");
        }
        return Promise.resolve({
          digest: t.main === true ? (merged ? "b1" : "m1") : "b1",
          pages: 1,
          nodes: 1,
          styles: 0,
          variables: 0,
        });
      },
      verifyTiming: fakeTiming(100),
    } as never,
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(r.r.done, true);
      assert.deepEqual(clicks.slice(-2), ["Merge branch", "Merge"]);
    },
  );
});

test("merge: verifies the captured main file after Figma redirects away from the branch", async () => {
  const clicks: string[] = [];
  const page = fakePage({
    present: (_r, n) => (n === "Merge" ? 0 : 1),
    clicks,
    text: () => REVIEW,
    url: () => (clicks.includes("Merge branch") ? `https://www.figma.com/design/${MAIN}/` : branchUrl),
  });
  const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
  await withIo(
    {
      readDigest: (tab) =>
        doc(
          (tab as unknown as { main?: boolean }).main === true && !clicks.includes("Merge branch") ? "main" : "branch",
        ),
      restBranches: (key) => {
        assert.equal(key, MAIN);
        return Promise.resolve([]);
      },
    },
    async () => {
      const result = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(result.r.done, true);
    },
  );
});

test("merge: the main file never reaches the branch digest: done false", async () => {
  const page = fakePage({
    present: (_r, n) => (n === "Merge" ? 0 : 1),
    clicks: [],
    text: () => REVIEW,
    url: branchUrl,
  });
  await withIo(
    {
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({ digest: t.main === true ? "m1" : "b1", pages: 1, nodes: 1, styles: 0, variables: 0 }),
    } as never,
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(r.r.done, false);
      assert.match(r.r.notes.join(" "), /NOT verified/);
    },
  );
});

// ---------- version.restore ----------

function versionsFetcher(list: () => { id: string; label: string | null }[]) {
  return (u: string) =>
    Promise.resolve(
      u.includes("/versions") ? { versions: list().map((v) => ({ ...v, created_at: `t${v.id}` })) } : { document: {} },
    );
}

test("restore: the label moved to another version id between plan and confirm refuses", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let list = [{ id: "100", label: "Baseline" }];
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => list),
      restDocDigest: (_k, _t, v) => Promise.resolve(v === undefined ? "now" : `doc-${v}`),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => {
          list = [{ id: "200", label: "Baseline" }];
        }),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Restore this version"));
});

test("restore: an ambiguous label is not possible; done only when the REST document equals the version", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let seen = 0;
  let effect = "now";
  const restored = () => clicks.filter((c) => c === "Restore this version").length > seen;
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [
        { id: "100", label: "Baseline" },
        { id: "101", label: "Twice" },
        { id: "102", label: "Twice" },
      ]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? `doc-${v}` : restored() ? effect : "now"),
    },
    async () => {
      const spec = GATE_SPECS["version.restore"]!;
      const amb = await spec.plan(tabOf(page) as never, { version: "Twice" });
      assert.equal(amb.possible, false);
      const bad = await planThenConfirm(spec, tabOf(page), { version: "Baseline" }, () => undefined);
      assert.equal(bad.r.done, false);
      seen = 1;
      effect = "doc-100";
      const good = await planThenConfirm(spec, tabOf(page), { version: "Baseline" }, () => undefined);
      assert.equal(good.r.done, true);
      assert.equal(good.r.verify?.["variables"], "not compared");
    },
  );
});

test("restore: an edit of the file after the plan refuses", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let file = "f1";
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? `doc-${v}` : "now"),
      readDigest: () => Promise.resolve({ digest: file, pages: 1, nodes: 1, styles: 0, variables: 0 }),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => {
          file = "f2";
        }),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Restore this version"));
});

test("restore: with a journaled variable digest, done needs the variables equal too", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let vars = "vars-changed";
  const restored = () => clicks.includes("Restore this version");
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined || restored() ? "doc-100" : "now"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => Promise.resolve(restored() ? vars : "vars-now"),
    },
    async () => {
      const spec = GATE_SPECS["version.restore"]!;
      const bad = await planThenConfirm(spec, tabOf(page), { version: "Baseline" }, () => undefined);
      assert.equal(bad.r.done, false);
      assert.equal(bad.r.verify?.["variables"], "differs");
      clicks.length = 0;
      vars = "vars-100";
      const good = await planThenConfirm(spec, tabOf(page), { version: "Baseline" }, () => undefined);
      assert.equal(good.r.done, true);
      assert.equal(good.r.verify?.["variables"], "proved");
    },
  );
});

test("restore without a token: a version journaled with its document digest is restored and verified from the page", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const restored = () => clicks.includes("Restore this version");
  await withIo(
    {
      token: () => undefined,
      fetchJson: () => Promise.reject(new Error("no REST in no-token mode")),
      restDocDigest: () => Promise.reject(new Error("no REST in no-token mode")),
      journaledByTitle: () => [
        { versionId: "100", variablesDigest: "vars-100", documentDigest: "doc-100", time: new Date().toISOString() },
      ],
      // Identity guard: the row shows this profile's editor and a fitting time.
      versionRowAria: () =>
        Promise.resolve(
          '- button "Baseline"\n- group "Version editors, 1 total":\n  - img "Test User"\n- text: just now',
        ),
      currentUserName: () => Promise.resolve("Test User"),
      documentDigest: () => Promise.resolve(restored() ? "doc-100" : "now"),
      variablesDigest: () => Promise.resolve(restored() ? "vars-100" : "vars-now"),
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline" },
        () => undefined,
      );
      assert.equal(r.p.possible, true);
      assert.equal(r.p.unverified, undefined);
      assert.deepEqual(r.order, ["version"]);
      assert.equal(r.r.done, true);
      assert.equal(r.r.verify?.["source"], "page");
      assert.equal(r.r.verify?.["variables"], "proved");
    },
  );
});

test("the editor guard reads the editors group, not the row text", async () => {
  // the description names this profile's user, the editors
  // group names another user. The guard must refuse: plan possible false, no "Restore this version" click.
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [
        { versionId: "100", variablesDigest: "vars-100", documentDigest: "doc-100", time: new Date().toISOString() },
      ],
      versionRowAria: () =>
        Promise.resolve(
          '- button "Baseline"\n- text: Reviewed by Test User\n- group "Version editors, 1 total":\n  - img "Other User"\n- text: just now',
        ),
      currentUserName: () => Promise.resolve("Test User"),
      documentDigest: () => Promise.resolve("now"),
      variablesDigest: () => Promise.resolve("vars-now"),
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, false);
      assert.match(p.summary, /may be another version/);
      assert.ok(!clicks.includes("Restore this version"));
    },
  );
  const { versionEditors } = await import("../src/ui-ops.ts");
  assert.deepEqual(versionEditors('- group "Version editors, 1 total":\n  - img "Test User"'), ["Test User"]);
  assert.deepEqual(versionEditors('- group "Version editors, 1 total": Person One'), ["Person One"]);
  assert.deepEqual(
    versionEditors('- group "Version editors, 2 total":\n  - img "A B"\n  - img "C D"\n- text: just now'),
    ["A B", "C D"],
  );
  assert.equal(versionEditors("- text: Reviewed by Test User"), null);
});

test("a failed restore check names the backup version of the batch label", async () => {
  // the backup version title uses the batch label (--label),
  // not the title of the restored version.
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [
        { versionId: "100", variablesDigest: "vars-100", documentDigest: "doc-100", time: new Date().toISOString() },
      ],
      versionRowAria: () =>
        Promise.resolve(
          '- button "Baseline"\n- group "Version editors, 1 total":\n  - img "Test User"\n- text: just now',
        ),
      currentUserName: () => Promise.resolve("Test User"),
      documentDigest: () => Promise.resolve("now"),
      variablesDigest: () => Promise.resolve("vars-now"),
      verifyTiming: fakeTiming(100),
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline", label: "Monthly cleanup" },
        () => undefined,
        undefined,
        // RunGate gives the exact title that versionThenConfirm saved (batch label and tag).
        () => versionTitle("version.restore", "Monthly cleanup", undefined, "abc123"),
      );
      assert.equal(r.r.done, false);
      const text = r.r.notes.join("\n");
      assert.match(text, /restore the version "Before version.restore: Monthly cleanup #abc123 \(bot\)"/);
      assert.doesNotMatch(text, /Before version.restore: Baseline/);
    },
  );
});

test("restore without a token: no journaled document digest gives done false and unverified (never done true)", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [],
      documentDigest: () => Promise.resolve("now"),
    },
    async () => {
      const spec = GATE_SPECS["version.restore"]!;
      const r = await planThenConfirm(spec, tabOf(page), { version: "Baseline" }, () => undefined);
      assert.equal(r.p.possible, true);
      assert.match(String(r.p.unverified?.[0]), /document of the version/);
      assert.ok(clicks.includes("Restore this version"));
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify["status"], "unverified");
      // Two journaled versions with the same title: also unverified.
      gateIo.journaledByTitle = () => [
        { versionId: "1", variablesDigest: "v", documentDigest: "d" },
        { versionId: "2", variablesDigest: "v", documentDigest: "d" },
      ];
      const p2 = await spec.plan(tabOf(page) as never, { version: "Baseline" });
      assert.match(String(p2.unverified?.[0]), /2 journaled versions/);
    },
  );
});

test("gateOutcome: a spec that says done true with a skipped check is not done", async () => {
  const { gateOutcome } = await import("../src/ui-ops.ts");
  const out = gateOutcome({ done: true, notes: [], verify: { unverified: ["x"] } });
  assert.equal(out.done, false);
  assert.equal(out.verify["status"], "unverified");
  assert.match(out.notes.join(" "), /Unverified: x/);
  assert.equal(gateOutcome({ done: true, notes: [] }).verify["status"], "verified");
  assert.equal(gateOutcome({ done: false, notes: [] }).verify["status"], "not verified");
});

test("restore: a read error while the editor reloads after the click does not end the check (live 2026-12-04)", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let reads = 0;
  const restored = () => clicks.includes("Restore this version");
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined || restored() ? "doc-100" : "now"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => {
        if (!restored()) return Promise.resolve("vars-now");
        reads++;
        return reads === 1
          ? Promise.reject(new Error("PLUGIN_API_UNAVAILABLE: No Plugin API (global figma)"))
          : Promise.resolve("vars-100");
      },
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline" },
        () => undefined,
      );
      assert.equal(r.r.done, true);
      assert.equal(r.r.verify?.["variables"], "proved");
    },
  );
});

test("restore: the backup version gets the same label: refused before the row is selected", async () => {
  const clicks: string[] = [];
  let backup = false;
  const page = fakePage({
    present: (_r, n) => (n === "Before version.restore: x" ? (backup ? 2 : 1) : 1),
    clicks,
  });
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() =>
        backup
          ? [
              { id: "300", label: "Before version.restore: x" },
              { id: "100", label: "Before version.restore: x" },
            ]
          : [{ id: "100", label: "Before version.restore: x" }],
      ),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? `doc-${v}` : "now"),
    },
    async () => {
      const spec = GATE_SPECS["version.restore"]!;
      const input = { version: "Before version.restore: x" };
      const p = await spec.plan(tabOf(page) as never, input);
      const rec = { bindHash: paramsHash(p.bind) };
      clicks.length = 0; // the plan selects the row; the confirm must not
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          input,
          (c) => assertSameBind(rec, c),
          () => {
            backup = true;
            return Promise.resolve();
          },
        ),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Restore this version"));
  assert.ok(!clicks.includes("Before version.restore: x"));
});

test("restore: document already equal and no journaled variables: not possible", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: () => Promise.resolve("same"),
      journaledVariables: () => undefined,
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, false);
    },
  );
});

test("acceptUpdates: an update that the panel adds during the version save refuses before the click", async () => {
  const clicks: string[] = [];
  let more = false;
  const page = fakePage({
    present: () => 1,
    clicks,
    snapshot: () =>
      more
        ? UPDATES.replace('  - button "Update all"', '  - button "Update instances of Field"\n  - button "Update all"')
        : UPDATES,
  });
  const remote: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    { kind: "component", key: "k2", name: "Field", digest: "f" },
  ];
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  await withIo(
    {
      token: () => "t",
      readRemote: () => Promise.resolve({ assets: remote, doc }),
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"])),
    },
    async () => {
      const spec = GATE_SPECS["library.acceptUpdates"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      const rec = { bindHash: paramsHash(p.bind) };
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          {},
          (c) => assertSameBind(rec, c),
          () => {
            more = true;
            return Promise.resolve();
          },
        ),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Update all"));
});

test("restore: the Plugin API of the tab does not come back after the click: the file is opened again (live 2026-12-04)", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const restored = () => clicks.includes("Restore this version");
  const oldTab = tabOf(page);
  let reopened = 0;
  await withIo(
    {
      token: () => "t",
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined || restored() ? "doc-100" : "now"),
      journaledVariables: () => "vars-100",
      variablesDigest: (t) =>
        t === (oldTab as never)
          ? restored()
            ? Promise.reject(new Error("No Plugin API (global figma) in the main world of the page."))
            : Promise.resolve("vars-now")
          : Promise.resolve("vars-100"),
      reopenRead: (_ctx, _url, fn) => {
        reopened++;
        return fn({ key: "fresh" } as never);
      },
    },
    async () => {
      const spec = GATE_SPECS["version.restore"]!;
      const input = { version: "Baseline", url: "https://www.figma.com/design/FileKey000000000000001/" };
      const r = await planThenConfirm(spec, oldTab, input, () => undefined, {});
      assert.equal(r.r.done, true);
      assert.equal(r.r.verify?.["variables"], "proved");
      assert.equal(reopened, 1);
    },
  );
});

test("acceptUpdates: an update that the panel adds during the REST reads after the backup refuses", async () => {
  const clicks: string[] = [];
  let more = false;
  let backup = false;
  const page = fakePage({
    present: () => 1,
    clicks,
    snapshot: () =>
      more
        ? UPDATES.replace('  - button "Update all"', '  - button "Update instances of Field"\n  - button "Update all"')
        : UPDATES,
  });
  const remote: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    { kind: "component", key: "k2", name: "Field", digest: "f" },
  ];
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  await withIo(
    {
      token: () => "t",
      readRemote: () => Promise.resolve({ assets: remote, doc }),
      remotePublishTimes: (a) => {
        // The panel changes while the REST reads after the backup run.
        if (backup) more = true;
        return Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"]));
      },
    },
    async () => {
      const spec = GATE_SPECS["library.acceptUpdates"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      const rec = { bindHash: paramsHash(p.bind) };
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          {},
          (c) => assertSameBind(rec, c),
          () => {
            backup = true;
            return Promise.resolve();
          },
        ),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Update all"));
});

test("acceptUpdates: a component that no item names changed after the click: done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, snapshot: () => UPDATES });
  const before: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    { kind: "component", key: "k2", name: "Field", digest: "f" },
  ];
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  await withIo(
    {
      token: () => "t",
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"])),
      readRemote: () =>
        Promise.resolve({
          assets: clicks.includes("Update all")
            ? [
                { ...before[0]!, digest: "b" },
                { ...before[1]!, digest: "g" },
              ]
            : before,
          doc,
        }),
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.acceptUpdates"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, false);
      assert.match(r.r.notes.join(" "), /not in the plan/);
    },
  );
});

test("publish: a deleted published style is a 'removed' item; done only when REST no longer lists it", async () => {
  let dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  let stillListed = true;
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withIo(
    {
      readAssets: () => Promise.resolve([]),
      restPublished: () => Promise.resolve(clicks.includes("Publish") && !stillListed ? [] : [body]),
      publishDialogState: () => Promise.resolve("clean" as const),
    },
    async () => {
      const spec = GATE_SPECS["library.publish"]!;
      // The confirm includes the owner's words because it removes assets.
      const words = { ownerWord: "Yes, remove the deleted style Body from the library." };
      const bad = await planThenConfirm(spec, tabOf(page), words, () => undefined);
      assert.deepEqual(bad.p.items, [{ name: "Body", kind: "style", change: "removed" }]);
      assert.equal(bad.r.done, false);
      assert.match(bad.r.notes.join(" "), /still published/);
      clicks.length = 0;
      stillListed = false;
      const good = await planThenConfirm(spec, tabOf(page), words, () => undefined);
      assert.equal(good.r.done, true);
      // No token: the deleted published style is not in REST's list; only the dialog shows it, so a dialog without
      // readable text refuses the plan. The plan with a readable dialog: the no-token tests.
      gateIo.token = () => undefined;
      dlg = "";
      await assert.rejects(spec.plan(tabOf(page) as never, {}), { code: "UI_CHANGED" });
    },
  );
});

// With a token, a publish that removes deleted published styles ran
// without the owner's words. A bulk removal needs them.
test("a publish with a token that removes published assets needs the owner's words", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
    const spec = GATE_SPECS["library.publish"]!;
    const p = await spec.plan(tabOf(page) as never, {});
    assert.match(p.notes.join(" "), /ownerWord/);
    await assert.rejects(
      spec.confirm(
        tabOf(page) as never,
        {},
        () => undefined,
        () => Promise.resolve(),
      ),
      { code: "CONFIRM_REQUIRED" },
    );
    assert.ok(!clicks.includes("Publish"));
  });
});

test("publish without a token: done only when the publish dialog opened again has nothing left to publish", async () => {
  for (const [state, done, status] of [
    ["clean", true, "verified"],
    ["pending", false, "not verified"],
    ["unreadable", false, "unverified"],
  ] as const) {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    // The dialog text (an empty text is refused).
    const p0 = page as unknown as { getByRole: (r: string, o?: { name?: string | RegExp }) => Record<string, unknown> };
    const orig = p0.getByRole;
    p0.getByRole = (r, o) => {
      const l = orig(r, o);
      if (r !== "dialog") return l;
      const self: Record<string, unknown> = {
        ...l,
        evaluate: () => Promise.resolve("Publish library Changes (1 of 1)"),
      };
      self["last"] = () => self;
      return self;
    };
    await withIo(
      {
        token: () => undefined,
        restPublished: () => Promise.reject(new Error("no REST in no-token mode")),
        readAssets: () => Promise.resolve([asset("1", clicks.includes("Publish") ? "CURRENT" : "CHANGED")]),
        publishDialogState: () => Promise.resolve(state),
      },
      async () => {
        const spec = GATE_SPECS["library.publish"]!;
        const p = await spec.plan(tabOf(page) as never, {});
        const rec = { bindHash: paramsHash(p.bind) };
        const r = await spec.confirm(
          tabOf(page) as never,
          {},
          (cur) => assertSameBind(rec, cur),
          () => Promise.resolve(),
        );
        const { gateOutcome } = await import("../src/ui-ops.ts");
        const out = gateOutcome(r);
        assert.equal(out.done, done, state);
        assert.equal(out.verify["status"], status, state);
      },
    );
  }
});

test("unpublish without a token: the page check passes but the result stays unverified", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, text: () => "Remove from library?" });
  await withIo(
    {
      token: () => undefined,
      restPublished: () => Promise.reject(new Error("no REST in no-token mode")),
      readAssets: () => Promise.resolve([asset("1", clicks.includes("Remove") ? "UNPUBLISHED" : "CURRENT")]),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      assert.match(String(p.unverified?.[0]), /deleted in the file/);
      const rec = { bindHash: paramsHash(p.bind) };
      const r = await spec.confirm(
        tabOf(page) as never,
        {},
        (cur) => assertSameBind(rec, cur),
        () => Promise.resolve(),
      );
      assert.ok(clicks.includes("Remove"));
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r);
      assert.equal(out.done, false);
      assert.equal(out.verify["status"], "unverified");
    },
  );
});

test("acceptUpdates: a newer library publish seen after the click gives done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, snapshot: () => UPDATES });
  const before: RemoteAsset[] = [{ kind: "component", key: "k1", name: "Button", digest: "a" }];
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  const clicked = () => clicks.includes("Update all");
  await withIo(
    {
      readRemote: () => Promise.resolve({ assets: clicked() ? [{ ...before[0]!, digest: "b" }] : before, doc }),
      remotePublishTimes: (a) =>
        Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, clicked() ? "r2" : "r1"])),
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.acceptUpdates"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, false);
      assert.match(r.r.notes.join(" "), /published again after the plan/);
    },
  );
});

test("restore: an edit right before the menu item refuses before the click", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? `doc-${v}` : "now"),
      // The file changes once the confirm has opened "More options for version" a second time (plan opens it once).
      readDigest: () =>
        Promise.resolve({
          digest: clicks.filter((c) => c === "More options for version").length >= 2 ? "edited" : "f1",
          pages: 1,
          nodes: 1,
          styles: 0,
          variables: 0,
        }),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => undefined),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Restore this version"));
});

test("merge: the main file has the branch content but the branch stays active: done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
  let active = true;
  await withIo(
    {
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({
          digest: t.main === true && !clicks.includes("Merge branch") ? "m1" : "b1",
          pages: 1,
          nodes: 1,
          styles: 0,
          variables: 0,
        }),
      restBranches: () => Promise.resolve(active ? [BRANCH] : []),
    } as never,
    async () => {
      const spec = GATE_SPECS["branch.merge"]!;
      const bad = await planThenConfirm(
        spec,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(bad.r.done, false);
      assert.equal(bad.r.verify?.["branchActive"], true);
      clicks.length = 0;
      active = false;
      const good = await planThenConfirm(
        spec,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.equal(good.r.done, true);
    },
  );
});

test("restore: document and variables already equal the version: not possible", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: () => Promise.resolve("same"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => Promise.resolve("vars-100"),
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, false);
      assert.match(p.summary, /already in the state/);
    },
  );
});

test("unpublish: a published style deleted from the file is an item; done only when REST no longer lists it", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let listed = true;
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withIo(
    {
      readAssets: () => Promise.resolve([]),
      restPublished: () => Promise.resolve(clicks.includes("Remove") && !listed ? [] : [body]),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.deepEqual(bad.p.items, [{ name: "Body", kind: "style", change: "unpublish (not in the file)" }]);
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      listed = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// Live 2026-12-08: a publish plan on the Design Kit counted 10662 published variants (still in the file) as removed.
const toggleSet: LibraryAsset = {
  kind: "component set",
  id: "4:1",
  key: "set-key",
  name: "Toggle",
  status: "CURRENT",
  hidden: false,
  digest: "d",
  variantKeys: ["on-key", "off-key"],
};
const toggleRest = [
  { kind: "component set" as const, key: "set-key", name: "Toggle" },
  { kind: "component" as const, key: "on-key", name: "State=On" },
  { kind: "component" as const, key: "off-key", name: "State=Off" },
];

test("publish: published variants that are still in the file are not removed; a deleted variant is", async () => {
  const page = fakePage({ present: () => 1, clicks: [], dialog: () => "Publish library Changes" });
  let local = toggleSet;
  await withIo(
    {
      readAssets: () => Promise.resolve([local, asset("9", "CHANGED")]),
      restPublished: () => Promise.resolve(toggleRest),
    },
    async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      assert.equal(p.counts?.["removed"], 0);
      assert.equal(p.items.filter((i) => i.change === "removed").length, 0);
      assert.match(p.notes.join(" "), /3 published components and styles, 0 of them no longer in the file/);
      local = { ...toggleSet, variantKeys: ["on-key"] };
      const q = await spec.plan(tabOf(page) as never, {});
      assert.equal(q.counts?.["removed"], 1);
      assert.deepEqual(
        q.items.filter((i) => i.change === "removed"),
        [{ name: "State=Off", kind: "component", change: "removed" }],
      );
      assert.match(q.notes.join(" "), /owner's words/);
    },
  );
});

// Another editor replaces a variant with an exact copy (new key) while the check just before the click reads REST.
// The publish facts read the file after REST, so the last read before the click sees the new key and the bind refuses.
test("publish: a variant replaced while the check before the click reads REST refuses the confirm", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => "Publish library Changes" });
  let local: LibraryAsset = { ...toggleSet, status: "CHANGED" };
  let restCalls = 0;
  await withIo(
    {
      readAssets: () => Promise.resolve([local]),
      restPublished: () => {
        restCalls++;
        // Call 3: the check after the version save, just before the click.
        if (restCalls === 3) local = { ...local, variantKeys: ["on-key", "copy-key"] };
        return Promise.resolve(toggleRest);
      },
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["library.publish"]!, tabOf(page), {}, () => undefined),
        {
          code: "CONFIRM_INVALID",
        },
      );
    },
  );
  assert.equal(restCalls, 3);
  assert.ok(!clicks.includes("Publish"), "Publish must not be clicked");
});

test("publish: keys swapped between variants after the plan (same set digest) refuse the confirm", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => "Publish library Changes" });
  let local: LibraryAsset = { ...toggleSet, status: "CHANGED" };
  await withIo(
    { readAssets: () => Promise.resolve([local]), restPublished: () => Promise.resolve(toggleRest) },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["library.publish"]!, tabOf(page), {}, () => {
          local = { ...local, variantKeys: ["off-key", "on-key"] };
        }),
        { code: "CONFIRM_INVALID" },
      );
    },
  );
  assert.ok(!clicks.includes("Publish"), "Publish must not be clicked");
});

test("unpublish: published variants of a local set are not items 'not in the file'; done only when REST drops them", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let variantsListed = true;
  await withIo(
    {
      readAssets: () =>
        Promise.resolve([
          { ...toggleSet, status: clicks.includes("Remove") ? ("UNPUBLISHED" as const) : ("CURRENT" as const) },
        ]),
      restPublished: () =>
        Promise.resolve(clicks.includes("Remove") ? (variantsListed ? toggleRest.slice(1) : []) : toggleRest),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.deepEqual(
        bad.p.items.map((i) => i.change),
        ["unpublish"],
      );
      assert.equal(bad.p.counts?.["published"], 1);
      // The set is UNPUBLISHED, but REST still lists its variants: not done.
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      variantsListed = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// After a partial unpublish the set is UNPUBLISHED, but REST can still list it and its variants: a new plan must
// offer them, and the result check must need REST to list none of them.
test("unpublish: assets that REST still lists for an UNPUBLISHED local set are items; done only when REST lists none", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      readAssets: () => Promise.resolve([{ ...toggleSet, status: "UNPUBLISHED" as const }]),
      restPublished: () => Promise.resolve(toggleRest.slice(1)),
    },
    async () => {
      const p = await GATE_SPECS["library.unpublish"]!.plan(tabOf(page) as never, {});
      assert.equal(p.possible, true);
      assert.deepEqual(p.items, [
        { name: "State=On", kind: "component", change: "unpublish (still listed by REST)" },
        { name: "State=Off", kind: "component", change: "unpublish (still listed by REST)" },
      ]);
      assert.equal(p.counts?.["published"], 2);
    },
  );
  const clicks: string[] = [];
  const page2 = fakePage({ present: () => 1, clicks });
  let setListed = true;
  await withIo(
    {
      readAssets: () => Promise.resolve([{ ...toggleSet, status: "UNPUBLISHED" as const }]),
      restPublished: () =>
        Promise.resolve(clicks.includes("Remove") ? (setListed ? toggleRest.slice(0, 1) : []) : toggleRest),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page2), {}, () => undefined);
      assert.deepEqual(
        bad.p.items.map((i) => i.name),
        ["Toggle", "State=On", "State=Off"],
      );
      // The variants are gone from REST, the set is still listed: not done.
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      setListed = false;
      const good = await planThenConfirm(spec, tabOf(page2), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

test("unpublish with a token: a key that REST lists first after the click keeps done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let lateListed = true;
  await withIo(
    {
      readAssets: () =>
        Promise.resolve([
          { ...toggleSet, status: clicks.includes("Remove") ? ("UNPUBLISHED" as const) : ("CURRENT" as const) },
        ]),
      restPublished: () =>
        Promise.resolve(clicks.includes("Remove") ? (lateListed ? toggleRest.slice(2) : []) : toggleRest.slice(0, 2)),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      lateListed = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// A local set that was UNPUBLISHED in the plan and that the Plugin API shows as published after the click (for
// example a publish by another editor): the library is not unpublished, even when REST lists no key at that read.
test("unpublish with a token: a local asset that is published after the click keeps done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const checkbox: LibraryAsset = {
    kind: "component set",
    id: "5:1",
    key: "cb-key",
    name: "Checkbox",
    status: "UNPUBLISHED",
    hidden: false,
    digest: "c",
    variantKeys: [],
  };
  let lateCurrent = true;
  await withIo(
    {
      readAssets: () =>
        Promise.resolve(
          clicks.includes("Remove")
            ? [
                { ...toggleSet, status: "UNPUBLISHED" as const },
                { ...checkbox, status: lateCurrent ? ("CURRENT" as const) : ("UNPUBLISHED" as const) },
              ]
            : [toggleSet, checkbox],
        ),
      restPublished: () => Promise.resolve(clicks.includes("Remove") ? [] : toggleRest),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.deepEqual(
        bad.p.items.map((i) => i.name),
        ["Toggle"],
      );
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      lateCurrent = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// Known limitation (docs/operations.md, Known limitations): the reads of the result check are not atomic. A publish by
// another editor during the REST read, after the Plugin API read, passes the check. A pass without that publish is
// done too; the test pins the limit so that a change to it is seen.
test("unpublish with a token: known limitation, a publish during the REST read of the result check passes it", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let republish = true;
  let republished = false;
  await withIo(
    {
      readAssets: () =>
        Promise.resolve([
          {
            ...toggleSet,
            status: clicks.includes("Remove") && !republished ? ("UNPUBLISHED" as const) : ("CURRENT" as const),
          },
        ]),
      restPublished: () => {
        if (!clicks.includes("Remove")) return Promise.resolve(toggleRest);
        if (republish) republished = true;
        return Promise.resolve([]);
      },
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(bad.r.done, true);
      clicks.length = 0;
      republish = false;
      republished = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// A publish while the result check reads the Plugin API statuses (the asset was already read UNPUBLISHED, REST gave an
// empty answer before): the REST read after the Plugin API read shows it, so the check does not pass.
test("unpublish with a token: a publish during the Plugin API read of the result check keeps done false", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let republish = true;
  let republished = false;
  await withIo(
    {
      readAssets: () => {
        if (!clicks.includes("Remove")) return Promise.resolve([toggleSet]);
        const status = republished ? ("CURRENT" as const) : ("UNPUBLISHED" as const);
        if (republish) republished = true;
        return Promise.resolve([{ ...toggleSet, status }]);
      },
      restPublished: () =>
        Promise.resolve(!clicks.includes("Remove") ? toggleRest : republished ? toggleRest.slice(0, 1) : []),
    },
    async () => {
      const spec = GATE_SPECS["library.unpublish"]!;
      const bad = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(bad.r.done, false);
      clicks.length = 0;
      republish = false;
      republished = false;
      const good = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      assert.equal(good.r.done, true);
    },
  );
});

// A Plugin API read of a large library can end after the poll deadline (the Design Kit read with digests took up to
// 120 s). The REST read that closes the same pass must still run, else a good unpublish gives done false.
test("unpublish with a token: a slow Plugin API read does not cut the closing REST read of the pass", async () => {
  const { assertPollTime } = await import("../src/gate-check.ts");
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let t = 0;
  await withIo(
    {
      verifyTiming: () => ({
        timeoutMs: 120_000,
        intervalMs: 5_000,
        now: () => t,
        sleep: (ms: number) => ((t += ms), Promise.resolve()),
      }),
      readAssets: () => {
        if (!clicks.includes("Remove")) return Promise.resolve([toggleSet]);
        t += 121_000;
        return Promise.resolve([{ ...toggleSet, status: "UNPUBLISHED" as const }]);
      },
      restPublished: () => {
        // As fetchJsonWith: no REST request starts after the poll deadline.
        assertPollTime("REST /v1/files/x/components");
        return Promise.resolve(clicks.includes("Remove") ? [] : toggleRest);
      },
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.unpublish"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, true);
    },
  );
});

// REST lags after the click and the Plugin API read of a large library ends after the poll deadline: the REST keys come
// from the read after the Plugin API read only, so a good unpublish is done.
test("unpublish with a token: REST keys come from the read after the slow Plugin API read only", async () => {
  const { assertPollTime } = await import("../src/gate-check.ts");
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let t = 0;
  await withIo(
    {
      verifyTiming: () => ({
        timeoutMs: 120_000,
        intervalMs: 5_000,
        now: () => t,
        sleep: (ms: number) => ((t += ms), Promise.resolve()),
      }),
      readAssets: () => {
        if (!clicks.includes("Remove")) return Promise.resolve([toggleSet]);
        t += 121_000;
        return Promise.resolve([{ ...toggleSet, status: "UNPUBLISHED" as const }]);
      },
      restPublished: () => {
        assertPollTime("REST /v1/files/x/components");
        // REST lists the set for 100 s after the click.
        return Promise.resolve(!clicks.includes("Remove") ? toggleRest : t < 100_000 ? toggleRest.slice(0, 1) : []);
      },
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.unpublish"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, true);
    },
  );
});

// Figma sets the status UNPUBLISHED a moment after the click. The result check reads statuses only (a full read with
// digests of a large library takes about 2 minutes), so it reads the status again in time.
test("unpublish with a token: the result check reads statuses only, so a late status is read again in time", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let t = 0;
  let statusReads = 0;
  await withIo(
    {
      verifyTiming: () => ({
        timeoutMs: 120_000,
        intervalMs: 5_000,
        now: () => t,
        sleep: (ms: number) => ((t += ms), Promise.resolve()),
      }),
      readAssets: () => {
        if (clicks.includes("Remove")) t += 118_000;
        return Promise.resolve([toggleSet]);
      },
      readStatuses: () => {
        t += 1_000;
        statusReads++;
        return Promise.resolve([
          { ...toggleSet, digest: "", status: statusReads === 1 ? ("CURRENT" as const) : ("UNPUBLISHED" as const) },
        ]);
      },
      restPublished: () => Promise.resolve(clicks.includes("Remove") ? [] : toggleRest),
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.unpublish"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, true);
      assert.equal(statusReads, 2);
    },
  );
});

// Figma sets the status UNPUBLISHED a moment after the click, and REST is slow (429 answers with Retry-After): the pass
// ends after the poll deadline. When REST lists no key and a status still shows a publish, the check reads the statuses
// once more, so a good unpublish is done.
test("unpublish with a token: after an empty slow REST read the statuses are read once more", async () => {
  const { assertPollTime } = await import("../src/gate-check.ts");
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let t = 0;
  let statusReads = 0;
  await withIo(
    {
      verifyTiming: () => ({
        timeoutMs: 120_000,
        intervalMs: 5_000,
        now: () => t,
        sleep: (ms: number) => ((t += ms), Promise.resolve()),
      }),
      readAssets: () => Promise.resolve([toggleSet]),
      readStatuses: () => {
        assertPollTime("Plugin API read");
        t += 3_000;
        statusReads++;
        return Promise.resolve([
          { ...toggleSet, digest: "", status: statusReads === 1 ? ("CURRENT" as const) : ("UNPUBLISHED" as const) },
        ]);
      },
      restPublished: () => {
        if (!clicks.includes("Remove")) return Promise.resolve(toggleRest);
        t += 118_000;
        return Promise.resolve([]);
      },
    },
    async () => {
      const r = await planThenConfirm(GATE_SPECS["library.unpublish"]!, tabOf(page), {}, () => undefined);
      assert.equal(r.r.done, true);
      assert.equal(statusReads, 2);
    },
  );
});

test("acceptUpdates: REST publish times only for the assets that the items name", async () => {
  const page = fakePage({ present: () => 1, clicks: [], snapshot: () => UPDATES });
  const many: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    ...Array.from({ length: 120 }, (_, i) => ({
      kind: "component" as const,
      key: `o${i}`,
      name: `Other ${i}`,
      digest: "x",
    })),
  ];
  const asked: string[] = [];
  await withIo(
    {
      readRemote: () =>
        Promise.resolve({ assets: many, doc: { digest: "d", pages: 1, nodes: 1, styles: 0, variables: 0 } }),
      remotePublishTimes: (a) => {
        asked.push(...a.map((x) => x.key));
        return Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, "t1"]));
      },
    },
    async () => {
      const p = await GATE_SPECS["library.acceptUpdates"]!.plan(tabOf(page) as never, {});
      assert.equal(p.possible, true);
      assert.deepEqual(asked, ["k1"]);
    },
  );
});

test("unpublish: no local assets but REST lists a published style: the plan goes on", async () => {
  const page = fakePage({ present: (_r, n) => (n.includes("Created in this file") ? 0 : 1), clicks: [] });
  await withIo(
    {
      readAssets: () => Promise.resolve([]),
      restPublished: () => Promise.resolve([{ kind: "style" as const, key: "body-key", name: "Body" }]),
    },
    async () => {
      const p = await GATE_SPECS["library.unpublish"]!.plan(tabOf(page) as never, {});
      assert.equal(p.possible, true);
      assert.equal(p.items.length, 1);
    },
  );
});

// ---------- no REST token ----------

test("merge without a token: done only when the main file has the branch content and its Branches dialog no longer lists the branch", async () => {
  for (const [listedAfter, done, status] of [
    [[], true, "verified"],
    [["f"], false, "not verified"],
    [undefined, false, "unverified"],
  ] as const) {
    const clicks: string[] = [];
    const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
    await withIo(
      {
        token: () => undefined,
        restBranches: () => Promise.reject(new Error("no REST in no-token mode")),
        readDigest: (t: { main?: boolean }) =>
          Promise.resolve({
            digest: t.main === true && !clicks.includes("Merge branch") ? "m1" : "b1",
            pages: 1,
            nodes: 1,
            styles: 0,
            variables: 0,
          }),
        // The branch tab is named "f" (tabOf); the plan sees it once in the dialog of the main file.
        mainBranchNames: () =>
          Promise.resolve(
            clicks.includes("Merge branch")
              ? listedAfter === undefined
                ? undefined
                : [...listedAfter]
              : ["f", "other"],
          ),
        // The reload of the main file reads the same list again (the dialog of the open tab can lag behind).
        reopenRead: () => Promise.resolve(listedAfter === undefined ? undefined : [...listedAfter]),
      } as never,
      async () => {
        const spec = GATE_SPECS["branch.merge"]!;
        const r = await planThenConfirm(
          spec,
          tabOf(page, BRANCH),
          {},
          () => undefined,
          mergeCtx(() => ""),
        );
        assert.equal(r.p.unverified, undefined);
        const { gateOutcome } = await import("../src/ui-ops.ts");
        const out = gateOutcome(r.r);
        assert.equal(out.done, done, JSON.stringify(listedAfter));
        assert.equal(out.verify["status"], status, JSON.stringify(listedAfter));
      },
    );
  }
});

test("merge without a token: a branch name listed twice in the plan makes the archive check unverified", async () => {
  const page = fakePage({
    present: (_r, n) => (n === "Merge" ? 0 : 1),
    clicks: [],
    text: () => REVIEW,
    url: branchUrl,
  });
  await withIo(
    {
      token: () => undefined,
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({ digest: t.main === true ? "m1" : "b1", pages: 1, nodes: 1, styles: 0, variables: 0 }),
      mainBranchNames: () => Promise.resolve(["f", "f"]),
    } as never,
    async () => {
      const p = await GATE_SPECS["branch.merge"]!.plan(tabOf(page, BRANCH) as never, {}, mergeCtx(() => "") as never);
      assert.match(String(p.unverified?.[0]), /lists "f" 2 times/);
    },
  );
});

test("publish without a token: another change list in the dialog between plan and confirm refuses before the click", async () => {
  const clicks: string[] = [];
  let dialog = "Publish library Changes Body Deleted";
  const page = fakePage({ present: () => 1, clicks });
  // The fake locator answers evaluate with the dialog text of this test.
  const p0 = page as unknown as { getByRole: (r: string, o?: { name?: string | RegExp }) => Record<string, unknown> };
  const orig = p0.getByRole;
  p0.getByRole = (r, o) => {
    const l = orig(r, o);
    if (r === "dialog") {
      const self: Record<string, unknown> = { ...l, evaluate: () => Promise.resolve(dialog) };
      self["last"] = () => self;
      self["first"] = () => self;
      return self;
    }
    return l;
  };
  await withIo(
    {
      token: () => undefined,
      readAssets: () => Promise.resolve([asset("1", "CHANGED")]),
      publishDialogState: () => Promise.resolve("clean" as const),
    },
    async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      assert.equal((p.bind as { dialog?: string }).dialog, "Publish library Changes Body Deleted");
      const rec = { bindHash: paramsHash(p.bind) };
      dialog = "Publish library Changes Body Deleted Heading Deleted";
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          {},
          (cur) => assertSameBind(rec, cur),
          () => Promise.resolve(),
        ),
        { code: "CONFIRM_INVALID" },
      );
      assert.equal(clicks.includes("Publish"), false);
    },
  );
});

test("parseActiveBranches: the group names of the Active tab of the Branches dialog (live ARIA 2026-12-06)", async () => {
  const { parseActiveBranches } = await import("../src/ui-ops.ts");
  const live = `- dialog "Branches":
  - heading "Branches" [level=2]
  - tablist:
    - tab "Active" [selected]
    - tab "Yours"
    - tab "Archived"
  - button "Create branch"
  - tabpanel "Active":
    - list:
      - group "Test branch":
        - button "Test branch Test User · Edited just now"
        - button "Open Test branch": Open
        - button "Options for Test branch"
      - group "second \\"quoted\\" branch":
        - button "x"
  - button "Close"`;
  assert.deepEqual(parseActiveBranches(live), ["Test branch", 'second "quoted" branch']);
  assert.deepEqual(parseActiveBranches(live.replace('tabpanel "Active"', 'tabpanel "Archived"')), []);
  assert.deepEqual(parseActiveBranches(""), []);
});

test("restore without a token refuses a variable edit made between the plan and the confirm", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let vars = "vars-now";
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [{ versionId: "100", variablesDigest: "vars-100", documentDigest: "doc-100" }],
      documentDigest: () => Promise.resolve("now"),
      variablesDigest: () => Promise.resolve(vars),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => {
          vars = "vars-edited";
        }),
        { code: "CONFIRM_INVALID" },
      );
      assert.equal(clicks.includes("Restore this version"), false);
    },
  );
});

test("merge without a token stays unverified when the plan could not read the branch list", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
  await withIo(
    {
      token: () => undefined,
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({
          digest: t.main === true && !clicks.includes("Merge branch") ? "m1" : "b1",
          pages: 1,
          nodes: 1,
          styles: 0,
          variables: 0,
        }),
      // Not readable in the plan and before the click; empty after the click.
      mainBranchNames: () => Promise.resolve(clicks.includes("Merge branch") ? [] : undefined),
    } as never,
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(page, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      assert.match(String(r.p.unverified?.[0]), /not readable/);
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify["status"], "unverified");
    },
  );
});

test("a publish dialog text over the limit is not planned; publishState needs a clean text", async () => {
  const { publishState, MAX_DIALOG_TEXT } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, true, "x"), "pending");
  assert.equal(publishState(true, false, "Publish library Changes (2 of 2) Body Deleted"), "pending");
  assert.equal(publishState(true, false, "Publish library Body Deleted"), "unreadable");
  assert.equal(publishState(true, false, "Publish library Your library is up to date"), "clean");
  assert.equal(publishState(false, false, ""), "unreadable");
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const p0 = page as unknown as { getByRole: (r: string, o?: { name?: string | RegExp }) => Record<string, unknown> };
  const orig = p0.getByRole;
  p0.getByRole = (r, o) => {
    const l = orig(r, o);
    if (r !== "dialog") return l;
    const self: Record<string, unknown> = {
      ...l,
      evaluate: () => Promise.resolve("Removed X ".repeat(MAX_DIALOG_TEXT / 5)),
    };
    self["last"] = () => self;
    return self;
  };
  await withIo({ token: () => undefined, readAssets: () => Promise.resolve([asset("1", "CHANGED")]) }, async () => {
    const p = await GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, {});
    assert.equal(p.possible, false);
    assert.match(p.summary, /limit/);
  });
});

test("publish without a token refuses when the dialog text is not readable; merge keeps facts when the reload fails", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, false, ""), "unreadable");
  const page = fakePage({ present: () => 1, clicks: [] });
  const p0 = page as unknown as { getByRole: (r: string, o?: { name?: string | RegExp }) => Record<string, unknown> };
  const orig = p0.getByRole;
  p0.getByRole = (r, o) => {
    const l = orig(r, o);
    if (r !== "dialog") return l;
    const self: Record<string, unknown> = { ...l, evaluate: () => Promise.reject(new Error("timeout")) };
    self["last"] = () => self;
    return self;
  };
  await withIo({ token: () => undefined, readAssets: () => Promise.resolve([asset("1", "CHANGED")]) }, async () => {
    await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, {}));
  });
  const clicks: string[] = [];
  const mpage = fakePage({ present: (_r, n) => (n === "Merge" ? 0 : 1), clicks, text: () => REVIEW, url: branchUrl });
  await withIo(
    {
      token: () => undefined,
      readDigest: (t: { main?: boolean }) =>
        Promise.resolve({
          digest: t.main === true && !clicks.includes("Merge branch") ? "m1" : "b1",
          pages: 1,
          nodes: 1,
          styles: 0,
          variables: 0,
        }),
      mainBranchNames: () => Promise.resolve(["f"]),
      reopenRead: () => Promise.reject(new Error("BUSY: Navigation rate guard")),
    } as never,
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["branch.merge"]!,
        tabOf(mpage, BRANCH),
        {},
        () => undefined,
        mergeCtx(() => ""),
      );
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify["status"], "unverified");
      assert.equal(out.verify["mainAfter"], "b1");
      assert.match(out.notes.join(" "), /not readable: read failed: BUSY/);
    },
  );
});

test("a publish dialog that still loads is not clean", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, false, "Publish library Loading…"), "unreadable");
});

// Notoken a dialog that shows only its title (the
// list and the button are not there yet) is not "nothing to publish"; clean needs an explicit sign.
test("a publish dialog with only its title is not clean", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, false, "Publish library"), "unreadable");
  assert.equal(publishState(true, false, "Publish library Your library is up to date"), "clean");
});

// Live form of the publish dialog opened again after a publish (2026-12-08, a test library): the list has only
// "Unchanged (<n>)", and the parts have no spaces between them. The team name is a sample.
const LIVE_CLEAN =
  "Publish libraryUnchanged (2)Publish toeveryone at Example Design Team (Team)everyone at Example Design Team (Team)CancelPublish";

test("the live publish dialog with only 'Unchanged (n)' and a disabled button is clean", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, false, LIVE_CLEAN), "clean");
  assert.equal(publishState(true, false, "Publish library Unchanged (12) Publish to everyone Cancel Publish"), "clean");
});

test("'Unchanged (n)' does not make a dialog with changes, an enabled button or other sections clean", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  // An enabled button stays pending.
  assert.equal(publishState(true, true, LIVE_CLEAN), "pending");
  // A change list stays pending.
  assert.equal(
    publishState(
      true,
      false,
      "Publish libraryChanges (1 of 1)ComponentsXAddedUnchanged (2)Publish toteamCancelPublish",
    ),
    "pending",
  );
  // A change word in the audience (a team name) does not change the clean form.
  assert.equal(
    publishState(true, false, "Publish libraryUnchanged (2)Publish toPlatform Changes (Team)CancelPublish"),
    "clean",
  );
  assert.equal(
    publishState(true, false, "Publish libraryUnchanged (2)Publish toPlatform Changes (2026) (Team)CancelPublish"),
    "clean",
  );
  assert.equal(
    publishState(true, false, "Publish libraryUnchanged (2)Publish toLoading Design (Team)CancelPublish"),
    "clean",
  );
  // A partial dialog without the buttons is not clean.
  assert.equal(publishState(true, false, "Publish libraryUnchanged (2)Publish to"), "unreadable");
  // Another section or a change word next to "Unchanged (n)" stays unreadable.
  assert.equal(
    publishState(true, false, "Publish libraryUnchanged (2)Deleted (1)XPublish toteamCancelPublish"),
    "unreadable",
  );
  assert.equal(
    publishState(true, false, "Publish libraryRemoved XUnchanged (2)Publish toteamCancelPublish"),
    "unreadable",
  );
  // Text after "Publish to" is the audience, not a change list: the live dialog lists its change sections before
  // "Publish to" (live plan text 2026-12-08: "Publish libraryChanges (2 of 2)...AddedPublish to..."). A change word
  // there is a part of a team name.
  assert.equal(publishState(true, false, "Publish libraryUnchanged (2)Publish toteam Added CancelPublish"), "clean");
  // "Unchanged" without its count, or a dialog that still loads, is not clean.
  assert.equal(publishState(true, false, "Publish libraryUnchangedPublish toteamCancelPublish"), "unreadable");
  assert.equal(publishState(true, false, "Publish libraryUnchanged (2)Loading…"), "unreadable");
  assert.equal(publishState(false, false, LIVE_CLEAN), "unreadable");
});

// REST has no published variables, so with a token a removal of
// published variables is not excluded either; the confirm needs the owner's words in both modes (spec change: before,
// a token made the words optional).
test("library.publish needs the owner's words on the confirm, also with a token", async () => {
  const { ownerWordSpec, assertOwnerWord } = await import("../src/ui-ops.ts");
  const spec = GATE_SPECS["library.publish"]!;
  await withIo({ token: () => undefined }, () => {
    assert.throws(() => assertOwnerWord(ownerWordSpec(spec), {}), { code: "CONFIRM_REQUIRED" });
    assert.equal(
      assertOwnerWord(ownerWordSpec(spec), { ownerWord: "yes, publish the test library" }),
      "yes, publish the test library",
    );
    return Promise.resolve();
  });
  await withIo({ token: () => "t" }, () => {
    assert.throws(() => assertOwnerWord(ownerWordSpec(spec), {}), { code: "CONFIRM_REQUIRED" });
    assert.equal(assertOwnerWord(ownerWordSpec(spec), { ownerWord: "yes, publish" }), "yes, publish");
    return Promise.resolve();
  });
});

test("restore identity guard: another time or another editor in the panel row refuses before the click", async () => {
  const { rowTimeFits } = await import("../src/ui-ops.ts");
  const now = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(rowTimeFits("just now", "2026-12-06T11:59:30Z", now), true);
  assert.equal(rowTimeFits("5 minutes ago", "2026-12-06T11:55:00Z", now), true);
  assert.equal(rowTimeFits("5 minutes ago", "2026-12-06T10:00:00Z", now), false);
  assert.equal(rowTimeFits("2 hours ago", "2026-12-06T10:00:00Z", now), true);
  assert.equal(rowTimeFits(undefined, "2026-12-06T10:00:00Z", now), false);
  assert.equal(rowTimeFits("tomorrow", "2026-12-06T10:00:00Z", now), false);
  const local = new Date(2026, 11, 3, 21, 54);
  assert.equal(rowTimeFits("Dec 3, 9:54 PM", local.toISOString(), now), true);
  assert.equal(rowTimeFits("Dec 3, 9:40 PM", local.toISOString(), now), false);
  assert.equal(rowTimeFits("Dec 4", local.toISOString(), now), false);
  for (const [aria, user] of [
    ['- button "Baseline"\n- img "Other Person"\n- text: just now', "Test User"],
    ['- button "Baseline"\n- img "Test User"\n- text: 3 days ago', "Test User"],
  ] as const) {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    await withIo(
      {
        token: () => undefined,
        journaledByTitle: () => [
          { versionId: "100", variablesDigest: "v", documentDigest: "d", time: new Date().toISOString() },
        ],
        versionRowAria: () => Promise.resolve(aria),
        currentUserName: () => Promise.resolve(user),
        documentDigest: () => Promise.resolve("now"),
      },
      async () => {
        const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
        assert.equal(p.possible, false, aria);
        assert.match(p.summary, /may be another version/);
        assert.equal(clicks.includes("Restore this version"), false);
      },
    );
  }
});

test("version.list: with a token the REST list (real ids, no panel); a REST error falls back to the panel", async () => {
  const op = [...UI_OPS, ...UI_OPS_2].find(({ id }) => id === "version.list");
  assert.ok(op);
  let panelOpened = 0;
  let pageUrl = "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/";
  const page = { close: () => Promise.resolve(), url: () => pageUrl };
  const tab = { key: "ExampleFileKeyAAAAAAAA", page, frames: { multiplayer: 0 } };
  const ctx = {
    tabs: {
      run: async (_url: string, _t: number, fn: (t: unknown) => Promise<unknown>) => ({ value: await fn(tab) }),
    },
  };
  const versions = {
    versions: [{ id: "77", created_at: "2026-12-05T10:00:00Z", label: "Release", description: null }],
  };
  await withIo({ token: () => "t", fetchJson: () => Promise.resolve(versions) }, async () => {
    const r = (await op.run(ctx as never, { url: "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/" })).data as {
      versions: { id?: string; label: string }[];
      fragile: boolean;
    };
    assert.deepEqual(r.versions, [{ id: "77", label: "Release", createdAt: "2026-12-05T10:00:00Z" }]);
    assert.equal(r.fragile, false);
  });
  // A REST error: the panel is read (here the fake page has no menu, so the panel read fails; the REST error note is
  // not the result).
  await withIo(
    {
      token: () => "t",
      fetchJson: () => {
        panelOpened++;
        return Promise.reject(new Error("REST 403 for /v1/files/ExampleFileKeyAAAAAAAA/versions"));
      },
    },
    async () => {
      await assert.rejects(
        op.run(ctx as never, { url: "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/" }),
        // The panel read started (the fake page has no menu: getByRole is missing), not a REST error.
        (e: unknown) => !/REST 403/.test(String(e)) && /getByRole/.test(String(e)),
      );
    },
  );
  assert.equal(panelOpened, 1);
  // Mode token without a token (gateIo.token throws NEEDS_TOKEN): the panel is read, no NEEDS_TOKEN.
  await withIo(
    {
      token: () => {
        throw Object.assign(new Error("needs token"), { code: "NEEDS_TOKEN" });
      },
    },
    async () => {
      await assert.rejects(
        op.run(ctx as never, { url: "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/" }),
        (e: unknown) => (e as { code?: string }).code !== "NEEDS_TOKEN",
      );
    },
  );
  // The REST key is the key of the page that loaded (after a redirect), not of the request.
  pageUrl = "https://www.figma.com/design/OtherMainFileKeyBBBBB/";
  const asked: string[] = [];
  await withIo(
    {
      token: () => "t",
      fetchJson: (u: string) => {
        asked.push(u);
        return Promise.resolve(versions);
      },
    },
    async () => {
      await op.run(ctx as never, { url: "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/" });
    },
  );
  assert.match(asked[0] ?? "", /\/files\/OtherMainFileKeyBBBBB\/versions/);
});

test("unpublish without a token and no published asset in the file is NEEDS_TOKEN, not 'nothing to unpublish'", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  // The only published asset is deleted in the file: the page sees no published asset; only REST lists it.
  await withIo({ token: () => undefined, readAssets: () => Promise.resolve([]) }, async () => {
    const spec = GATE_SPECS["library.unpublish"]!;
    await assert.rejects(
      spec.plan(tabOf(page) as never, {}),
      (e: Error & { code?: string }) => e.code === "NEEDS_TOKEN" && /deleted in the file/.test(e.message),
    );
    assert.deepEqual(clicks, []);
  });
  // With a token REST proves that nothing is published: the plan says so.
  await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
    const p = await GATE_SPECS["library.unpublish"]!.plan(tabOf(page) as never, {});
    assert.equal(p.possible, false);
    assert.match(p.summary, /Nothing to unpublish/);
  });
});

// A change card that the parser can not split makes the change list incomplete: no code.
test("merge plan with an unreadable change card is not possible; a layer named Edited stays in the list", async () => {
  const doc = (digest: string) => Promise.resolve({ digest, pages: 1, nodes: 1, styles: 0, variables: 0 });
  const io = { readDigest: (t: unknown) => doc((t as { main?: boolean }).main === true ? "m1" : "b1") };
  const named = `Branch review\nx · 2 changes\n❖ Page 1\nEdited\nEdited\nEdited\nButton\nYou are able to merge this branch.`;
  const broken = `Branch review\nx · 2 changes\n❖ Page 1\nEdited\nButton\nRemoved\nYou are able to merge this branch.`;
  for (const [text, possible, changes] of [
    [named, true, 2],
    [broken, false, 1],
  ] as const) {
    const page = fakePage({
      present: (_r, n) => (n === "Merge" ? 0 : 1),
      clicks: [],
      text: () => text,
      url: branchUrl,
    });
    await withIo(io, async () => {
      const p = await GATE_SPECS["branch.merge"]!.plan(tabOf(page, BRANCH) as never, {}, mergeCtx(() => "") as never);
      assert.equal(p.possible, possible, JSON.stringify(p.notes));
      assert.equal(p.counts?.["changes"], changes);
    });
  }
});

// ---------- Restore with REST and a variable deleted and made again ----------

test("restore with REST: same document and variable values but other variable ids is possible", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: () => Promise.resolve("same"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => Promise.resolve("vars-100"),
      journaledVariableIds: () => "ids-100",
      variableIdsDigest: () => Promise.resolve("ids-new"),
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, true, p.summary);
    },
  );
});

test("restore with REST: a variable made again after the plan (other id) refuses before the click", async () => {
  for (const when of ["between", "after the backup"] as const) {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    let ids = "ids-a";
    await withIo(
      {
        fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
        restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? "doc-100" : "now"),
        variableIdsDigest: () => Promise.resolve(ids),
      },
      async () => {
        await assert.rejects(
          planThenConfirm(
            GATE_SPECS["version.restore"]!,
            tabOf(page),
            { version: "Baseline" },
            () => {
              if (when === "between") ids = "ids-b";
            },
            undefined,
            () => {
              if (when === "after the backup") ids = "ids-b";
            },
          ),
          { code: "CONFIRM_INVALID" },
          when,
        );
        assert.ok(!clicks.includes("Restore this version"), when);
      },
    );
  }
});

test("restore with REST: done needs the journaled variable ids too", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const restored = () => clicks.includes("Restore this version");
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined || restored() ? "doc-100" : "now"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => Promise.resolve(restored() ? "vars-100" : "vars-now"),
      journaledVariableIds: () => "ids-100",
      variableIdsDigest: () => Promise.resolve("ids-now"), // the old variable ids did not come back
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline" },
        () => undefined,
      );
      assert.ok(restored());
      assert.equal(r.r.done, false);
    },
  );
});

// The clean phrases "No changes" and "No new changes" contain the word Changes.
test("publishState reads 'No changes' and 'No new changes' as clean; a change word outside them stays unreadable", async () => {
  const { publishState } = await import("../src/ui-ops.ts");
  assert.equal(publishState(true, false, "Publish library No changes"), "clean");
  assert.equal(publishState(true, false, "Publish library No new changes to publish"), "clean");
  assert.equal(publishState(true, false, "Publish library No new changes Body Deleted"), "unreadable");
  assert.equal(publishState(true, false, "Publish library No changes Loading"), "unreadable");
  assert.equal(publishState(true, true, "No changes"), "pending");
});

// The file name is data, not the name of an action control ("Shared Components" has "share").
test("unpublish plan opens the card of a file named 'Shared Components'", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo({ readAssets: () => Promise.resolve([asset("1", "CURRENT")]) }, async () => {
    const p = await GATE_SPECS["library.unpublish"]!.plan(
      { ...tabOf(page), info: { fileName: "Shared Components" } } as never,
      {},
    );
    assert.equal(p.possible, true, p.summary);
  });
});

// The last check before the menu item reads the variable ids first and the document
// last, so a layer edit during the ids read is seen.
test("an edit during the last ids read before the click refuses", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let idsCalls = 0;
  let doc = "d1";
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? "doc-100" : "now"),
      readDigest: () => Promise.resolve({ digest: doc, pages: 1, nodes: 1, styles: 0, variables: 0 }),
      variableIdsDigest: () => {
        // Plan, confirm, after the backup, last check: the edit comes during the fourth read.
        if (++idsCalls === 4) doc = "d2";
        return Promise.resolve("ids-a");
      },
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => undefined),
        { code: "CONFIRM_INVALID" },
      );
      // Plan, confirm, after the backup, last check (ids, document, ids again).
      assert.equal(idsCalls, 5);
      assert.ok(!clicks.includes("Restore this version"));
    },
  );
});

test("restore without REST: other variable ids (same values) is not 'already'; the plan binds them", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [
        {
          versionId: "100",
          variablesDigest: "vars-100",
          documentDigest: "doc-100",
          variableIdsDigest: "ids-100",
          time: new Date().toISOString(),
        },
      ],
      versionRowAria: () =>
        Promise.resolve(
          '- button "Baseline"\n- group "Version editors, 1 total":\n  - img "Test User"\n- text: just now',
        ),
      currentUserName: () => Promise.resolve("Test User"),
      documentDigest: () => Promise.resolve("doc-100"),
      variablesDigest: () => Promise.resolve("vars-100"),
      variableIdsDigest: () => Promise.resolve("ids-now"),
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, true, p.summary);
      assert.equal((p.bind as { fileIds?: string }).fileIds, "ids-now");
    },
  );
});

// Keep the library variable update result unverified. Library variables have no REST publish
// time, so a newer publish of a variable between plan and click is not seen. The plan and the result say so.
test("acceptUpdates: a library variable update is unverified in the plan and the result", async () => {
  const clicks: string[] = [];
  const page = fakePage({
    present: () => 1,
    clicks,
    snapshot: () => UPDATES.replace("Update instances of Button", "Update instances of tokens"),
  });
  const before: RemoteAsset[] = [
    { kind: "variable", key: "v1", name: "color/primary", collection: "tokens", digest: "a" },
  ];
  const updated = () => clicks.includes("Update all");
  const doc = { digest: "doc", pages: 1, nodes: 1, styles: 0, variables: 0 };
  await withIo(
    {
      token: () => "t",
      remotePublishTimes: (a) => Promise.resolve(a.map((x): [string, string, string | null] => [x.kind, x.key, null])),
      readRemote: () => Promise.resolve({ assets: updated() ? [{ ...before[0]!, digest: "b" }] : before, doc }),
    },
    async () => {
      const spec = GATE_SPECS["library.acceptUpdates"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      assert.match((p.unverified ?? []).join(" "), /library variable/);
      const r = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify?.["status"], "unverified");
    },
  );
});

// A variable edit during the last document read (after the ids read) was not seen. The
// ids are read again after the document.
test("a variable edit during the last document read refuses before the click", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  let docCalls = 0;
  let ids = "ids-a";
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: (_k, _t, v) => Promise.resolve(v !== undefined ? "doc-100" : "now"),
      readDigest: () => {
        // Plan, confirm, after the backup, last check: the variable edit comes during the fourth read.
        if (++docCalls === 4) ids = "ids-b";
        return Promise.resolve({ digest: "d1", pages: 1, nodes: 1, styles: 0, variables: 0 });
      },
      variableIdsDigest: () => Promise.resolve(ids),
    },
    async () => {
      await assert.rejects(
        planThenConfirm(GATE_SPECS["version.restore"]!, tabOf(page), { version: "Baseline" }, () => undefined),
        { code: "CONFIRM_INVALID" },
      );
      assert.equal(docCalls, 4);
      assert.ok(!clicks.includes("Restore this version"));
    },
  );
});

test("a version whose ids digest was not stable at the save is never 'already'", async () => {
  const page = fakePage({ present: () => 1, clicks: [] });
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: () => Promise.resolve("same"),
      journaledVariables: () => "vars-100",
      variablesDigest: () => Promise.resolve("vars-100"),
      journaledVariableIds: () => null,
      variableIdsDigest: () => Promise.resolve("ids-now"),
    },
    async () => {
      const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
      assert.equal(p.possible, true, p.summary);
    },
  );
});

// A version whose ids digest is unstable may differ only in the ids; when the document and
// the variable values already equal the version before the click, the result can not be proved: unverified.
test("unstable ids and equal digests before the click give an unverified result", async () => {
  const { gateOutcome } = await import("../src/ui-ops.ts");
  // With REST.
  {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    await withIo(
      {
        fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
        restDocDigest: () => Promise.resolve("same"),
        journaledVariables: () => "vars-100",
        variablesDigest: () => Promise.resolve("vars-100"),
        journaledVariableIds: () => null,
      },
      async () => {
        const r = await planThenConfirm(
          GATE_SPECS["version.restore"]!,
          tabOf(page),
          { version: "Baseline" },
          () => undefined,
        );
        assert.ok(clicks.includes("Restore this version"));
        const out = gateOutcome(r.r);
        assert.equal(out.done, false);
        assert.equal(out.verify?.["status"], "unverified");
      },
    );
  }
  // Without REST.
  {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    await withIo(
      {
        token: () => undefined,
        journaledByTitle: () => [
          {
            versionId: "100",
            variablesDigest: "vars-100",
            documentDigest: "doc-100",
            variableIdsUnstable: true,
            time: new Date().toISOString(),
          },
        ],
        versionRowAria: () =>
          Promise.resolve(
            '- button "Baseline"\n- group "Version editors, 1 total":\n  - img "Test User"\n- text: just now',
          ),
        currentUserName: () => Promise.resolve("Test User"),
        documentDigest: () => Promise.resolve("doc-100"),
        variablesDigest: () => Promise.resolve("vars-100"),
      },
      async () => {
        const r = await planThenConfirm(
          GATE_SPECS["version.restore"]!,
          tabOf(page),
          { version: "Baseline" },
          () => undefined,
        );
        assert.ok(clicks.includes("Restore this version"));
        const out = gateOutcome(r.r);
        assert.equal(out.done, false);
        assert.equal(out.verify?.["status"], "unverified");
      },
    );
  }
});

// No extra variables read before the click (a read there widened the window, and a
// temporary edit during it set a wrong flag). Unstable ids and a document equal to the version: unverified, also when
// the variable values differ.
test("unstable ids and an equal document: unverified without an extra read", async () => {
  const { gateOutcome } = await import("../src/ui-ops.ts");
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  const varsAt: boolean[] = [];
  const restored = () => clicks.includes("Restore this version");
  await withIo(
    {
      fetchJson: versionsFetcher(() => [{ id: "100", label: "Baseline" }]),
      restDocDigest: () => Promise.resolve("same"),
      journaledVariables: () => "vars-100",
      journaledVariableIds: () => null,
      variablesDigest: () => {
        varsAt.push(clicks.includes("Restore this version"));
        return Promise.resolve(restored() ? "vars-100" : "vars-now");
      },
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline" },
        () => undefined,
      );
      assert.ok(restored());
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify?.["status"], "unverified");
      // Reads of the variables before the click: only the one of the plan (document already equal).
      assert.equal(varsAt.filter((after) => !after).length, 1);
    },
  );
});

// With a REST token a deleted published variable (REST has none) was
// not in the plan ("Nothing to publish" without the dialog), the dialog text was not bound, and the result did not read
// the dialog again. The token mode now uses the dialog as the no-token mode does.
test("publish with a token binds the dialog, plans from it, and is done only with a clean dialog after", async () => {
  const withDialog = (text: () => string) => {
    const clicks: string[] = [];
    const page = fakePage({ present: () => 1, clicks });
    const p0 = page as unknown as { getByRole: (r: string, o?: { name?: string | RegExp }) => Record<string, unknown> };
    const orig = p0.getByRole;
    p0.getByRole = (r, o) => {
      const l = orig(r, o);
      if (r !== "dialog") return l;
      const self: Record<string, unknown> = { ...l, evaluate: () => Promise.resolve(text()) };
      self["last"] = () => self;
      return self;
    };
    return { page, clicks };
  };
  // Only a deleted published variable: no local asset to publish, the dialog shows the change.
  {
    const { page } = withDialog(() => "Publish library Changes (1 of 1) color/legacy Deleted");
    await withIo(
      {
        token: () => "t",
        restPublished: () => Promise.resolve([]),
        readAssets: () => Promise.resolve([asset("1", "CURRENT")]),
      },
      async () => {
        const p = await GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, {});
        assert.notEqual(p.possible, false, p.summary);
        assert.match(JSON.stringify(p.bind), /color\/legacy Deleted/);
      },
    );
  }
  for (const [state, done] of [
    ["clean", true],
    ["pending", false],
  ] as const) {
    const { page, clicks } = withDialog(() => "Publish library Changes (1 of 1)");
    await withIo(
      {
        token: () => "t",
        restPublished: () => Promise.resolve([]),
        readAssets: () => Promise.resolve([asset("1", clicks.includes("Publish") ? "CURRENT" : "CHANGED")]),
        publishDialogState: () => Promise.resolve(state),
      },
      async () => {
        const spec = GATE_SPECS["library.publish"]!;
        const p = await spec.plan(tabOf(page) as never, {});
        const rec = { bindHash: paramsHash(p.bind) };
        const r = await spec.confirm(
          tabOf(page) as never,
          {},
          (cur) => assertSameBind(rec, cur),
          () => Promise.resolve(),
        );
        assert.equal(r.done, done, state);
      },
    );
  }
});

// The publish dialog opened again after the click showed "Loading" for some seconds; the check
// read it once and the result was unverified. The check waits until the dialog has loaded (a limit).
test("the publish dialog check waits while the dialog loads", async () => {
  const { publishDialogState } = await import("../src/ui-ops.ts");
  let reads = 0;
  const page = fakePage({
    // No enabled "Publish" button in the dialog: nothing left to publish.
    present: (role, name) => (role === "button" && name === "Publish" ? 0 : 1),
    clicks: [],
    dialog: () => (++reads < 3 ? "Publish library Loading" : "Publish library Your library is up to date"),
  });
  (page as unknown as { waitForTimeout: () => Promise<void> }).waitForTimeout = () => Promise.resolve();
  const notes: string[] = [];
  assert.equal(await publishDialogState(tabOf(page) as never, notes), "clean", notes.join(" | "));
  assert.ok(reads >= 3);
});

// The plan read the dialog after 3 s while it still loaded (no change list, no enabled
// button) and answered "Nothing to publish" for a deleted published variable. The dialog is read only after it loaded.
test("the plan reads the publish dialog after it loaded", async () => {
  let reads = 0;
  const loaded = () => reads >= 3;
  const page = fakePage({
    present: (role, name) => (role === "button" && name === "Publish" ? (loaded() ? 1 : 0) : 1),
    clicks: [],
    dialog: () => (++reads < 3 ? "Publish library Loading" : "Publish library Changes (1 of 1) color/legacy Deleted"),
  });
  (page as unknown as { waitForTimeout: () => Promise<void> }).waitForTimeout = () => Promise.resolve();
  await withIo(
    {
      token: () => "t",
      restPublished: () => Promise.resolve([]),
      readAssets: () => Promise.resolve([asset("1", "CURRENT")]),
    },
    async () => {
      const p = await GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, {});
      assert.notEqual(p.possible, false, p.summary);
      assert.match(JSON.stringify(p.bind), /color\/legacy Deleted/);
    },
  );
});

// The ARIA snapshot (YAML) quotes a text value with ": " in it, so the
// editor "Design: Anna" was read with its quotes and the restore guard refused the own backup version.
test("versionEditors reads a quoted YAML text value", async () => {
  const { versionEditors } = await import("../src/ui-ops.ts");
  assert.deepEqual(versionEditors('- group "Version editors, 1 total": "Design: Anna"'), ["Design: Anna"]);
  assert.deepEqual(versionEditors('- group "Version editors, 1 total":\n  - text: "Design: Anna"'), ["Design: Anna"]);
  assert.deepEqual(versionEditors("- group \"Version editors, 1 total\": 'It''s: me'"), ["It's: me"]);
});

// Playwright quotes the whole line `- 'img "Design: Anna"'` in YAML when the name has ": ";
// versionEditors gave [] and the restore guard refused the own backup version.
test("versionEditors reads a YAML-quoted img line", async () => {
  const { versionEditors } = await import("../src/ui-ops.ts");
  assert.deepEqual(versionEditors(`- group "Version editors, 1 total":\n  - 'img "Design: Anna"'`), ["Design: Anna"]);
  assert.deepEqual(versionEditors(`- group "Version editors, 1 total":\n  - img "Say \\"hi\\""`), ['Say "hi"']);
});

// A journal line of document digest format 2 counts again (same digest for a file without
// same-name items), but for a file that has same-name collections, variables or styles the two formats differ: the
// plan states that the result can not be verified.
test("a format 2 digest of a file with same-name items is unverified in the plan", async () => {
  for (const [same, expectNote] of [
    [true, true],
    [false, false],
  ] as const) {
    const page = fakePage({ present: () => 1, clicks: [] });
    await withIo(
      {
        token: () => undefined,
        journaledByTitle: () => [
          {
            versionId: "1",
            variablesDigest: "v",
            documentDigest: "d",
            documentDigestFormat: 2,
            time: new Date().toISOString(),
          },
        ],
        versionRowAria: () =>
          Promise.resolve('- button "Baseline"\n- group "Version editors, 1 total": Test User\n- text: just now'),
        currentUserName: () => Promise.resolve("Test User"),
        documentDigest: () => Promise.resolve("now"),
        sameNames: () => Promise.resolve(same),
      },
      async () => {
        const p = await GATE_SPECS["version.restore"]!.plan(tabOf(page) as never, { version: "Baseline" });
        const note = (p.unverified ?? []).some((u) => /older digest format/.test(u));
        assert.equal(note, expectNote, JSON.stringify(p.unverified));
      },
    );
  }
});

// A format 2 digest of a version whose file got same-name items only by the restore (a
// rename) gave "differs" (done false, unverified []); the result is unverified with the reason.
test("same-name items after the restore make a format 2 result unverified", async () => {
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks });
  await withIo(
    {
      token: () => undefined,
      journaledByTitle: () => [
        {
          versionId: "1",
          variablesDigest: "v",
          documentDigest: "d",
          documentDigestFormat: 2,
          time: new Date().toISOString(),
        },
      ],
      versionRowAria: () =>
        Promise.resolve('- button "Baseline"\n- group "Version editors, 1 total": Test User\n- text: just now'),
      currentUserName: () => Promise.resolve("Test User"),
      documentDigest: () => Promise.resolve("now"),
      // Same-name items only after the click (a rename by the restore).
      sameNames: () => Promise.resolve(clicks.includes("Restore this version")),
      verifyTiming: () => ({ timeoutMs: 1, intervalMs: 1 }),
    },
    async () => {
      const r = await planThenConfirm(
        GATE_SPECS["version.restore"]!,
        tabOf(page),
        { version: "Baseline", label: "restore test" },
        () => undefined,
      );
      const { gateOutcome } = await import("../src/ui-ops.ts");
      const out = gateOutcome(r.r);
      assert.equal(out.done, false);
      assert.equal(out.verify["status"], "unverified", JSON.stringify(out.verify));
    },
  );
});

// The plan read the publish dialog after at most 10 reads (about 20 s) also while it still
// loaded, and answered "Nothing to publish" for a deleted published variable that the dialog showed at 24 s. The plan
// waits for the dialog up to the time limit of the operation (timeoutSec), and a dialog that still loads at the limit
// gives EDITOR_TIMEOUT, never "Nothing to publish".
test("the publish plan waits for the dialog up to timeoutSec, and a dialog that still loads is an error", async () => {
  for (const kind of ["late", "never"] as const) {
    let reads = 0;
    const loaded = () => kind === "late" && reads >= 13;
    const page = fakePage({
      present: (role, name) => (role === "button" && name === "Publish" ? (loaded() ? 1 : 0) : 1),
      clicks: [],
      dialog: () => (
        ++reads,
        loaded() ? "Publish library Changes (1 of 1) color/legacy Deleted" : "Publish library Loading…"
      ),
    });
    (page as unknown as { waitForTimeout: () => Promise<void> }).waitForTimeout = () =>
      new Promise((r) => setTimeout(r, 1));
    await withIo(
      {
        token: () => "t",
        restPublished: () => Promise.resolve([]),
        readAssets: () => Promise.resolve([asset("1", "CURRENT")]),
      },
      async () => {
        const run = GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: kind === "late" ? 90 : 1 });
        if (kind === "late") {
          const p = await run;
          assert.notEqual(p.possible, false, p.summary);
          assert.match(JSON.stringify(p.bind), /color\/legacy Deleted/);
        } else {
          await assert.rejects(run, (e: unknown) => e instanceof CliFailure && e.code === "EDITOR_TIMEOUT");
        }
      },
    );
  }
});

test("the loading sign of the publish dialog is the title alone or a loading text, not an asset name", async () => {
  const { dialogLoading } = await import("../src/ui-ops.ts");
  assert.equal(dialogLoading("Publish library"), true);
  assert.equal(dialogLoading("Publish library Loading"), true);
  assert.equal(dialogLoading("Publish library Loading…"), true);
  assert.equal(dialogLoading("Publish library Loading..."), true);
  // A loading text with an ellipsis after a part of the list still loads.
  assert.equal(dialogLoading("Publish library Changes Loading..."), true);
  assert.equal(dialogLoading("Publish library Changes Loading…"), true);
  // An asset named "Loading" (no ellipsis) in a loaded change list is not a loading sign.
  assert.equal(dialogLoading("Publish library Changes (1 of 1) Loading Changed"), false);
  assert.equal(dialogLoading("Publish library Changes (1 of 1) color/legacy Deleted"), false);
});

// A dialog without readable text gives UI_CHANGED also with a short time limit (it gave
// EDITOR_TIMEOUT with --timeout 1 and UI_CHANGED with the default limit).
test("an unreadable publish dialog gives UI_CHANGED with each time limit", async () => {
  for (const timeoutSec of [1]) {
    const page = fakePage({ present: () => 1, clicks: [], dialog: () => "" });
    (page as unknown as { waitForTimeout: (ms: number) => Promise<void> }).waitForTimeout = (ms) =>
      new Promise((r) => setTimeout(r, ms));
    await withIo(
      { token: () => "t", restPublished: () => Promise.resolve([]), readAssets: () => Promise.resolve([]) },
      async () => {
        await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec }), {
          code: "UI_CHANGED",
        });
      },
    );
  }
});

// With --timeout 1 the plan read the dialog after the fixed 3 s wait and accepted a
// dialog that was ready at 2 s. The waits end at the time limit, and a dialog that is not ready at the limit is an
// error.
test("no dialog read after the time limit of the plan", async () => {
  const t0 = Date.now();
  const page = fakePage({
    present: () => 1,
    clicks: [],
    dialog: () =>
      Date.now() - t0 >= 2000 ? "Publish library Changes (1 of 1) color/legacy Deleted" : "Publish library Loading…",
  });
  (page as unknown as { waitForTimeout: (ms: number) => Promise<void> }).waitForTimeout = (ms) =>
    new Promise((r) => setTimeout(r, ms));
  await withIo(
    { token: () => "t", restPublished: () => Promise.resolve([]), readAssets: () => Promise.resolve([]) },
    async () => {
      await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
        code: "EDITOR_TIMEOUT",
      });
    },
  );
  assert.ok(Date.now() - t0 < 1900, `${Date.now() - t0} ms`);
});

test("ready text returned after the publish deadline cannot produce a plan", async (t) => {
  let now = 0;
  let reads = 0;
  t.mock.method(Date, "now", () => now);
  const page = fakePage({
    present: () => 1,
    clicks: [],
    dialog: () => {
      reads++;
      now += 1_001;
      return "Publish library Changes (1 of 1) color/legacy Deleted";
    },
  });
  await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
    await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
      code: "EDITOR_TIMEOUT",
    });
  });
  assert.equal(reads, 1, "The plan must not read the dialog again after the deadline.");
});

test("a late poll wakeup does not start another publish dialog read", async (t) => {
  let now = 0;
  let reads = 0;
  t.mock.method(Date, "now", () => now);
  const page = fakePage({
    present: () => 1,
    clicks: [],
    dialog: () => {
      reads++;
      return now >= 1_000 ? "Publish library Changes color/legacy Deleted" : "Publish library Changes Loading…";
    },
  });
  page.waitForTimeout = () => {
    now = 1_020;
    return Promise.resolve();
  };
  await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
    await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
      code: "EDITOR_TIMEOUT",
    });
  });
  assert.equal(reads, 1, "Only the read before the deadline is allowed.");
});

test("no dialog after the publish opener gives UI_CHANGED even when the lookup uses the budget", async () => {
  const page = fakePage({
    present: (role) => (role === "dialog" ? 0 : 1),
    clicks: [],
    dialog: () => new Promise<string>(() => undefined),
  });
  await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
    await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
      code: "UI_CHANGED",
    });
  });
});

test("a slow file-menu lookup does not click after the publish deadline", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const clicks: string[] = [];
  const page = fakePage({
    present: () => 1,
    clicks,
    menuCount: () => {
      now = 1_250;
      return 1;
    },
  });
  await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
    await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
      code: "EDITOR_TIMEOUT",
    });
  });
  assert.deepEqual(clicks, []);
});

test("the opener name read cannot hold the publish plan past its deadline", async () => {
  let complete = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clicks: string[] = [];
  const page = fakePage({
    present: () => 1,
    clicks,
    publishMenuName: () =>
      new Promise((resolve) => {
        timer = setTimeout(() => {
          complete = true;
          resolve("Publish library…");
        }, 1_500);
      }),
  });

  try {
    await withIo({ readAssets: () => Promise.resolve([]) }, async () => {
      await assert.rejects(GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, { timeoutSec: 1 }), {
        code: "EDITOR_TIMEOUT",
      });
    });
    assert.equal(complete, false, "The plan must reject while the late name read is still pending.");
    assert.deepEqual(clicks, ["Edit file menu"]);
  } finally {
    clearTimeout(timer);
  }
});

// ---------- unattended publish (config unattendedPublish) ----------

async function withUnattendedPublish(on: boolean, fn: () => Promise<void>): Promise<void> {
  const { reloadConfig } = await import("../src/config.ts");
  const k = "FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH";
  const old = process.env[k];
  process.env[k] = on ? "1" : "0";
  reloadConfig();
  try {
    await fn();
  } finally {
    if (old === undefined) delete process.env[k];
    else process.env[k] = old;
    reloadConfig();
  }
}

test("unattended publish on: the plan says that the publish removes published assets; the confirm needs no owner's words", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(true, () =>
    withIo(
      {
        readAssets: () => Promise.resolve([]),
        restPublished: () => Promise.resolve(clicks.includes("Publish") ? [] : [body]),
        publishDialogState: () => Promise.resolve("clean" as const),
      },
      async () => {
        const spec = GATE_SPECS["library.publish"]!;
        const { p, r, order } = await planThenConfirm(spec, tabOf(page), {}, () => undefined);
        assert.match(p.summary, /remove 1 deleted assets from the library/);
        assert.equal(p.counts?.["removed"], 1);
        const notes = p.notes.join(" ");
        assert.match(notes, /The publish removes 1 published assets/);
        assert.match(notes, /Unattended publish is on/);
        assert.doesNotMatch(notes, /the confirm needs the owner's words/);
        // The bind check, the version before the click and the check after the click stay.
        assert.deepEqual(order, ["version"]);
        assert.ok(clicks.includes("Publish"));
        assert.equal(r.done, true);
      },
    ),
  );
});

test("unattended publish off: the plan and the confirm of a removing publish still need the owner's words", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(false, () =>
    withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const p = await spec.plan(tabOf(page) as never, {});
      assert.match(p.notes.join(" "), /The publish removes 1 published assets: the confirm needs the owner's words/);
      assert.doesNotMatch(p.notes.join(" "), /Unattended publish/);
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          {},
          () => undefined,
          () => Promise.resolve(),
        ),
        { code: "CONFIRM_REQUIRED" },
      );
      assert.ok(!clicks.includes("Publish"));
    }),
  );
});

test("unattended publish on: a publish on a work file keeps the owner's words in the plan notes and the confirm", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(true, () =>
    withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
      const spec = GATE_SPECS["library.publish"]!;
      const p = await spec.plan(tabOf(page) as never, { workFile: true });
      assert.match(p.notes.join(" "), /the confirm needs the owner's words/);
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          { workFile: true },
          () => undefined,
          () => Promise.resolve(),
        ),
        { code: "CONFIRM_REQUIRED" },
      );
      assert.ok(!clicks.includes("Publish"));
    }),
  );
});

test("publish without a token: a dialog that lists deleted assets is named in the summary, also with unattended publish on", async () => {
  const dlg = "Publish library Changes Deleted Old button";
  const page = fakePage({ present: () => 1, clicks: [], dialog: () => dlg });
  for (const on of [false, true])
    await withUnattendedPublish(on, () =>
      withIo({ token: () => undefined, readAssets: () => Promise.resolve([asset("1", "CHANGED")]) }, async () => {
        const p = await GATE_SPECS["library.publish"]!.plan(tabOf(page) as never, {});
        assert.match(p.summary, /the publish dialog lists deleted or removed assets/, String(on));
      }),
    );
});

test("unattended publish on: the spec confirm of a removing publish refuses an ownerWord with a refusal before the click", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(true, () =>
    withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
      const spec = GATE_SPECS["library.publish"]!;
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          { ownerWord: "wait" },
          () => undefined,
          () => Promise.resolve(),
        ),
        { code: "CONFIRM_REQUIRED" },
      );
      assert.ok(!clicks.includes("Publish"));
    }),
  );
});

test("unattended publish on: the spec confirm of a removing publish refuses ownerWord N before the click", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(true, () =>
    withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
      const spec = GATE_SPECS["library.publish"]!;
      for (const w of ["N", ""])
        await assert.rejects(
          spec.confirm(
            tabOf(page) as never,
            { ownerWord: w },
            () => undefined,
            () => Promise.resolve(),
          ),
          { code: "CONFIRM_REQUIRED" },
          JSON.stringify(w),
        );
      assert.ok(!clicks.includes("Publish"));
    }),
  );
});

test("unattended publish on: the spec confirm of a removing publish refuses ownerWord null before the click", async () => {
  const dlg = "Publish library Changes";
  const clicks: string[] = [];
  const page = fakePage({ present: () => 1, clicks, dialog: () => dlg });
  const body = { kind: "style" as const, key: "body-key", name: "Body" };
  await withUnattendedPublish(true, () =>
    withIo({ readAssets: () => Promise.resolve([]), restPublished: () => Promise.resolve([body]) }, async () => {
      const spec = GATE_SPECS["library.publish"]!;
      await assert.rejects(
        spec.confirm(
          tabOf(page) as never,
          { ownerWord: null },
          () => undefined,
          () => Promise.resolve(),
        ),
        { code: "CONFIRM_REQUIRED" },
      );
      assert.ok(!clicks.includes("Publish"));
    }),
  );
});
