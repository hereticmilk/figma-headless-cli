import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OP_META } from "../src/optable.ts";
import { OPS } from "../src/registry.ts";
import { ERROR_CODES } from "../src/errors.ts";
import { errorEnvelope, okEnvelope } from "../src/output.ts";
import { CliFailure } from "../src/errors.ts";
import { INVALID, VALID, VALID_STAGE2 } from "./fixtures/samples.ts";
import { doc, operations, validateOutput } from "./openapi.ts";

test("the registry and the OpenAPI operations match (id, route, class, implemented)", () => {
  const ops = operations();
  assert.deepEqual(ops.map((o) => o.operationId).sort(), OPS.map((c) => c.id).sort());
  for (const c of OPS) {
    const op = ops.find((o) => o.operationId === c.id);
    assert.equal(op?.path, c.route, `route of ${c.id}`);
    assert.equal(op?.cls, c.cls, `class of ${c.id}`);
    assert.equal(op?.implemented, c.implemented, `implemented flag of ${c.id}`);
    // the contract tells which operations have a daemon route.
    assert.equal(op?.daemon, c.daemon, `daemon flag of ${c.id}`);
  }
});

test("the light CLI table equals the registry (id, route, class, implemented, daemon, needsUrl)", () => {
  const meta = (o: {
    id: string;
    route: string;
    cls: string;
    implemented: boolean;
    daemon: boolean;
    needsUrl: boolean;
  }) => [o.id, o.route, o.cls, o.implemented, o.daemon, o.needsUrl];
  assert.deepEqual(OPS.map(meta), OP_META.map(meta));
});

test("the surface has the gate and write operations", () => {
  // Core operations only (compat operations carry the tag "bridge").
  const by = (cls: string) =>
    operations()
      .filter((o) => !o.tags.includes("bridge"))
      .filter((o) => o.cls === cls)
      .map((o) => o.operationId)
      .sort();
  assert.deepEqual(by("gate"), [
    "branch.merge",
    "library.acceptUpdates",
    "library.publish",
    "library.unpublish",
    "version.restore",
  ]);
  assert.deepEqual(by("write"), [
    "branch.create",
    "file.create",
    "nodes.rebind",
    "variables.setValues",
    "version.save",
  ]);
});

test("the spec marks exactly the destructive gates of the code (x-figma-headless-cli-destructive)", async () => {
  const { DESTRUCTIVE_GATE_IDS } = await import("../src/ui-ops.ts");
  const marked = operations()
    .filter((o) => !o.tags.includes("bridge"))
    .filter((o) => o.destructive)
    .map((o) => o.operationId)
    .sort();
  assert.deepEqual(marked, [...DESTRUCTIVE_GATE_IDS].sort());
  // library.publish can remove published assets.
  assert.deepEqual(marked, ["branch.merge", "library.publish", "library.unpublish"]);
});

test("the error codes of the code and of the spec are the same", () => {
  const schemas = (doc["components"] as { schemas: Record<string, { enum?: string[] }> }).schemas;
  assert.deepEqual([...(schemas["ErrorCode"]?.enum ?? [])].sort(), [...ERROR_CODES].sort());
});

for (const [id, sample] of [...VALID, ...VALID_STAGE2]) {
  test(`valid sample of ${id} (${(sample as { ok: boolean }).ok ? "ok" : "error"}) passes the schema`, () => {
    assert.deepEqual(validateOutput(id, sample), []);
  });
}

test("the unknown reachedVia sample fails on /data/reachedVia only", () => {
  const sample = INVALID.find(([, , why]) => why === "unknown reachedVia")?.[1];
  const errors = validateOutput("plugin.eval", sample);
  assert.ok(errors.length > 0);
  assert.ok(
    errors.every((e) => e.startsWith("/data/reachedVia")),
    errors.join("; "),
  );
});

for (const [id, sample, why] of INVALID) {
  test(`invalid sample of ${id} fails the schema: ${why}`, () => {
    assert.notDeepEqual(validateOutput(id, sample), []);
  });
}

test("envelopes built by the code pass the schema", () => {
  const meta = { durationMs: 1, browser: { channel: "chrome" as const, headless: true } };
  assert.deepEqual(
    validateOutput(
      "auth.status",
      okEnvelope("auth.status", { loggedIn: false, finalPath: "/login", toolHome: "/x", configFile: null }, meta),
    ),
    [],
  );
  assert.deepEqual(
    validateOutput(
      "file.open",
      errorEnvelope("file.open", new CliFailure("EDITOR_TIMEOUT", "t", { title: "Figma" }), meta),
    ),
    [],
  );
  assert.deepEqual(validateOutput("file.open", errorEnvelope("file.open", new Error("boom"))), []);
});

test("a gate plan with unverified checks passes the strict contract (core and full)", async () => {
  const { parse } = await import("yaml");
  const fs = await import("node:fs");
  const plan = {
    step: "plan",
    action: "library.unpublish",
    fileKey: "FileKeyAAAAAAAAAAAAAAA",
    fileName: "f",
    confirmCode: "c",
    expiresAt: "2026-12-06T00:00:00.000Z",
    summary: "s",
    items: [],
    screenshot: "/x.png",
    fragile: true,
    notes: [],
    journal: { file: "/j.jsonl" },
    unverified: ["published assets that are deleted in the file are only in the REST list"],
  };
  const meta = { durationMs: 1, browser: { channel: "chrome" as const, headless: true } };
  const env = okEnvelope("library.unpublish", plan, meta);
  assert.deepEqual(validateOutput("library.unpublish", env), []);
  // Strict: the plan schema lists unverified as a property (a client with additionalProperties false accepts it).
  for (const d of [
    doc,
    parse(fs.readFileSync(new URL("../spec/openapi.yaml", import.meta.url), "utf8")) as typeof doc,
  ]) {
    const s = (d["components"] as { schemas: Record<string, { properties?: Record<string, unknown> }> }).schemas;
    assert.ok(s["GatePlan"]?.properties?.["unverified"] !== undefined, "GatePlan.unverified");
    assert.deepEqual(
      Object.keys(plan).filter((k) => s["GatePlan"]?.properties?.[k] === undefined),
      [],
    );
  }
});

test("an operation whose body fields are all optional does not require a body (POST /auth/status)", () => {
  const comps = (doc["components"] as { schemas: Record<string, { required?: string[]; allOf?: unknown[] }> }).schemas;
  const required = (s: { $ref?: string; required?: string[]; allOf?: unknown[] } | undefined): string[] => {
    if (s === undefined) return [];
    if (s.$ref !== undefined) return required(comps[s.$ref.split("/").pop() ?? ""]);
    return [...(s.required ?? []), ...(s.allOf ?? []).flatMap((x) => required(x as typeof s))];
  };
  const bad: string[] = [];
  for (const o of operations()) {
    const post = (doc["paths"] as Record<string, Record<string, Record<string, unknown>>>)[o.path]?.["post"];
    const rb = post?.["requestBody"] as
      { required?: boolean; content: Record<string, { schema: { $ref?: string } }> } | undefined;
    if (rb === undefined) continue;
    if (required(rb.content["application/json"]?.schema).length === 0 && rb.required === true) bad.push(o.operationId);
  }
  assert.deepEqual(bad, []);
});
