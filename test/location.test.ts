import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { locationFrom } from "../src/location.ts";
import { assertAllowedTarget, TEST_FOLDER_ID } from "../src/policy.ts";

test("location from the sidebar: project link, folder link, drafts, unknown", () => {
  assert.deepEqual(locationFrom(["https://www.figma.com/files/1000000000000000001/project/222333444"], ""), {
    kind: "project",
    id: "222333444",
  });
  assert.deepEqual(locationFrom(["https://www.figma.com/files/1000000000000000001/folder/111222333"], ""), {
    kind: "project",
    id: "111222333",
  });
  assert.deepEqual(locationFrom(["https://evil.example/files/1/project/111222333"], ""), { kind: "unknown" });
  assert.deepEqual(locationFrom([], "example scratch (bot)\nDrafts"), { kind: "drafts" });
  assert.deepEqual(locationFrom([], "something"), { kind: "unknown" });
});

test("gate/write target rule: scratch key, test folder, released key; else refused", () => {
  assert.equal(TEST_FOLDER_ID, "111222333");
  assert.doesNotThrow(() => assertAllowedTarget("ScratchFileEEEEEEEEEEE", undefined, { kind: "drafts" })); // gitleaks:allow
  assert.doesNotThrow(
    () => assertAllowedTarget("BranchKey0000000000001", "ScratchFileEEEEEEEEEEE", { kind: "drafts" }), // gitleaks:allow
  );
  assert.doesNotThrow(() =>
    assertAllowedTarget("AnyKey0000000000000001", undefined, { kind: "project", id: "111222333" }),
  );
  assert.throws(() => assertAllowedTarget("AnyKey0000000000000001", undefined, { kind: "project", id: "222333444" }), {
    code: "DENIED_FILE",
  });
  assert.throws(() => assertAllowedTarget("AnyKey0000000000000001", undefined, { kind: "drafts" }), {
    code: "DENIED_FILE",
  });
  assert.throws(() => assertAllowedTarget("AnyKey0000000000000001", undefined, { kind: "unknown" }), {
    code: "DENIED_FILE",
  });
});

// Location proof without a navigation, cached 10 min per file key.
test("policyLocation: REST proof, cache per key with a lifetime, fallback to a new tab", async () => {
  const { policyLocation, clearProofCache, PROOF_TTL_MS } = await import("../src/location.ts");
  clearProofCache();
  let now = 1_000_000;
  let restCalls = 0;
  let tabCalls = 0;
  const deps = {
    token: "test-token",
    projectId: "111222333",
    folderName: "example_test folder",
    fetchFolder: (k: string) => (
      restCalls++,
      Promise.resolve(k === "InFolderKey00000000001" ? "example_test folder" : "")
    ),
    fresh: () => (tabCalls++, Promise.resolve({ kind: "drafts" as const })),
    now: () => now,
  };
  const tab = { page: {} as never };
  assert.deepEqual(await policyLocation(tab, ["InFolderKey00000000001"], deps), {
    kind: "project",
    id: "111222333",
    source: "rest",
  });
  assert.equal((await policyLocation(tab, ["InFolderKey00000000001"], deps)).source, "cache");
  assert.equal(restCalls, 1);
  // Another key never uses the cache of the first key; a key outside the folder is unknown and not cached.
  assert.deepEqual(await policyLocation(tab, ["OtherKey00000000000002"], deps), { kind: "unknown", source: "rest" });
  assert.equal((await policyLocation(tab, ["OtherKey00000000000002"], deps)).source, "rest");
  // After the lifetime: a new REST proof.
  now += PROOF_TTL_MS;
  assert.equal((await policyLocation(tab, ["InFolderKey00000000001"], deps)).source, "rest");
  // No token or a REST error: a new tab.
  clearProofCache();
  assert.deepEqual(await policyLocation(tab, ["InFolderKey00000000001"], { ...deps, token: "" }), {
    kind: "drafts",
    source: "tab",
  });
  assert.equal(
    (
      await policyLocation(tab, ["InFolderKey00000000001"], {
        ...deps,
        fetchFolder: () => Promise.reject(new Error("REST 500")),
      })
    ).source,
    "tab",
  );
  assert.equal(tabCalls, 2);
  clearProofCache();
});

// A folder link in the page body (no sidebar) is not proof of the file location.
test("readLocation: without the sidebar a body link to the test folder gives unknown", async () => {
  const { readLocation } = await import("../src/location.ts");
  const FOLDER = "https://www.figma.com/files/1000000000000000001/project/111222333";
  const page = {
    getByRole: (role: string) =>
      role === "button"
        ? { first: () => ({ count: () => Promise.resolve(0), click: () => Promise.resolve() }) }
        : { first: () => ({ count: () => Promise.resolve(0) }) },
    locator: () => ({
      getByRole: () => ({ evaluateAll: () => Promise.resolve([FOLDER]) }),
      innerText: () => Promise.resolve(""),
    }),
    waitForTimeout: () => Promise.resolve(),
  };
  assert.deepEqual(await readLocation(page as never), { kind: "unknown" });
});

// The owner's FIGMA_HEADLESS_CLI_REST_MODE (for example "token") must not change a test run.
test("test isolation: the REST mode of a test run is auto, also with FIGMA_HEADLESS_CLI_REST_MODE=token outside", async () => {
  const { restMode } = await import("../src/rest.ts");
  assert.equal(restMode(), "auto");
});
