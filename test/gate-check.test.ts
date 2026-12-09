// Facts of the UI gates: the in-page digest library on fake Plugin API objects, the pure
// result checks, the REST helpers with a fake fetcher, and the gate specs with a fake tab and fake readers (gateIo).
import assert from "node:assert/strict";
import test from "node:test";
import "./isolate.ts";
import {
  DIGEST_LIB,
  assetBind,
  notPublished,
  notUpdated,
  pollUntil,
  fetchJsonWith,
  notInFile,
  removedPublished,
  remotePublishTimes,
  restDocDigest,
  restVersions,
  stillPublished,
  toPublish,
  toUnpublish,
  unplannedChanges,
  updateProblems,
  type LibraryAsset,
  type RemoteAsset,
} from "../src/gate-check.ts";

// ---------- fake Plugin API ----------

interface FakeNode {
  id: string;
  type: string;
  name: string;
  width?: number;
  fills?: unknown[];
  children?: FakeNode[];
  parent?: FakeNode | null;
  key?: string;
  remote?: boolean;
  status?: string;
  boundVariables?: Record<string, unknown>;
  main?: FakeNode;
  getPublishStatusAsync?: () => Promise<string>;
  getMainComponentAsync?: () => Promise<FakeNode | null>;
  findAll?: (f: (n: FakeNode) => boolean) => FakeNode[];
}

function node(n: FakeNode): FakeNode {
  for (const c of n.children ?? []) c.parent = n;
  n.getPublishStatusAsync = () => Promise.resolve(n.status ?? "UNPUBLISHED");
  if (n.main !== undefined) n.getMainComponentAsync = () => Promise.resolve(n.main ?? null);
  n.findAll = (f) => {
    const out: FakeNode[] = [];
    const walk = (x: FakeNode) => {
      for (const c of x.children ?? []) {
        if (f(c)) out.push(c);
        walk(c);
      }
    };
    walk(n);
    return out;
  };
  return n;
}

interface FakeVar {
  id: string;
  key: string;
  name: string;
  variableCollectionId: string;
  resolvedType: string;
  valuesByMode: Record<string, unknown>;
  hiddenFromPublishing: boolean;
  remote: boolean;
  scopes: string[];
  description: string;
  codeSyntax: Record<string, string>;
  getPublishStatusAsync: () => Promise<string>;
}

function fakeFigma(pages: FakeNode[], vars: FakeVar[] = [], remoteVars: FakeVar[] = []) {
  const root = node({ id: "0:0", type: "DOCUMENT", name: "Document", children: pages });
  const col = {
    id: "VariableCollectionId:1:1",
    name: "tokens",
    key: "colkey",
    modes: [{ modeId: "1:0", name: "Light" }],
    hiddenFromPublishing: false,
    remote: false,
    variableIds: vars.map((v) => v.id),
    getPublishStatusAsync: () => Promise.resolve("CURRENT"),
  };
  const all = [...vars, ...remoteVars];
  return {
    root: Object.assign(root, {
      findAllWithCriteria: (c: { types: string[] }) => {
        const out: FakeNode[] = [];
        for (const p of pages) out.push(...(p.findAll?.((n) => c.types.includes(n.type)) ?? []));
        return out;
      },
    }),
    variables: {
      getLocalVariableCollectionsAsync: () => Promise.resolve(vars.length > 0 ? [col] : []),
      getLocalVariablesAsync: () => Promise.resolve(vars),
      getVariableByIdAsync: (id: string) => Promise.resolve(all.find((v) => v.id === id) ?? null),
      getVariableCollectionByIdAsync: () => Promise.resolve({ name: "remote tokens" }),
    },
    getLocalPaintStylesAsync: () => Promise.resolve([]),
    getLocalTextStylesAsync: () => Promise.resolve([]),
    getLocalEffectStylesAsync: () => Promise.resolve([]),
    getLocalGridStylesAsync: () => Promise.resolve([]),
    getStyleByIdAsync: () => Promise.resolve(null),
  };
}

const AsyncFunction = (Object.getPrototypeOf(async () => undefined) as { constructor: unknown }).constructor as new (
  ...args: string[]
) => (...a: unknown[]) => Promise<unknown>;

/** Runs DIGEST_LIB + tail in Node with the fake figma (the same text that runs in the page). */
function runLib(figma: unknown, tail: string): Promise<unknown> {
  return new AsyncFunction("figma", `${DIGEST_LIB}\n${tail}`)(figma);
}

function variable(id: string, name: string, value: unknown, remote = false): FakeVar {
  return {
    id,
    key: `key-${id}`,
    name,
    variableCollectionId: "VariableCollectionId:1:1",
    resolvedType: "COLOR",
    valuesByMode: { "1:0": value },
    hiddenFromPublishing: false,
    remote,
    scopes: ["ALL_SCOPES"],
    description: "",
    codeSyntax: {},
    getPublishStatusAsync: () => Promise.resolve("CURRENT"),
  };
}

function libraryFile(opts: { width?: number; fill?: number; idPrefix?: string; status?: string } = {}) {
  const p = opts.idPrefix ?? "";
  const rect = node({
    id: `${p}3:1`,
    type: "RECTANGLE",
    name: "bg",
    width: 10,
    fills: [{ type: "SOLID", color: { r: opts.fill ?? 0.5, g: 0, b: 0 } }],
    boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: `VariableID:${p}9:1` }] },
  });
  const comp = node({
    id: `${p}2:1`,
    type: "COMPONENT",
    name: "Button",
    width: opts.width ?? 100,
    status: opts.status ?? "CHANGED",
    children: [rect],
  });
  const page = node({ id: `${p}0:1`, type: "PAGE", name: "Page 1", children: [comp] });
  return fakeFigma([page], [variable(`VariableID:${p}9:1`, "color/bg", { r: 1, g: 1, b: 1, a: 1 })]);
}

// ---------- digest library ----------

test("docDigest: same content with other node and variable ids gives the same digest (branch vs main)", async () => {
  const a = (await runLib(libraryFile(), "return await docDigest();")) as { digest: string; nodes: number };
  const b = (await runLib(libraryFile({ idPrefix: "77" }), "return await docDigest();")) as { digest: string };
  assert.equal(a.digest, b.digest);
  assert.equal(a.nodes, 3);
});

test("docDigest ignores layers panel expansion without ignoring layer changes", async () => {
  const collapsed = libraryFile();
  const expanded = libraryFile();
  const collapsedLayer = collapsed.root.children?.[0]?.children?.[0];
  const expandedLayer = expanded.root.children?.[0]?.children?.[0];
  assert.ok(collapsedLayer && expandedLayer);
  Object.assign(collapsedLayer, { expanded: false });
  Object.assign(expandedLayer, { expanded: true });
  const a = await runLib(collapsed, "return await docDigest();");
  const b = await runLib(expanded, "return await docDigest();");
  assert.deepEqual(b, a);
});

test("docDigest: a new fill of a node that is already edited changes the digest", async () => {
  const a = (await runLib(libraryFile({ fill: 0.5 }), "return await docDigest();")) as { digest: string };
  const b = (await runLib(libraryFile({ fill: 0.6 }), "return await docDigest();")) as { digest: string };
  assert.notEqual(a.digest, b.digest);
});

test("libraryAssets: a width change of a CHANGED component changes its digest and the bind", async () => {
  const a = (await runLib(libraryFile({ width: 100 }), "return await libraryAssets();")) as LibraryAsset[];
  const b = (await runLib(libraryFile({ width: 104 }), "return await libraryAssets();")) as LibraryAsset[];
  const ca = a.find((x) => x.kind === "component");
  const cb = b.find((x) => x.kind === "component");
  assert.equal(ca?.status, "CHANGED");
  assert.equal(cb?.status, "CHANGED");
  assert.notEqual(ca?.digest, cb?.digest);
  assert.notDeepEqual(assetBind(a), assetBind(b));
  assert.deepEqual(
    a.map((x) => x.kind),
    ["component", "variable collection", "variable"],
  );
});

test("libraryAssets: variants are inside their set; a name with _ or . is hidden", async () => {
  const v1 = node({ id: "4:2", type: "COMPONENT", name: "State=On", width: 1 });
  const set = node({ id: "4:1", type: "COMPONENT_SET", name: "Toggle", children: [v1], status: "CURRENT" });
  const priv = node({ id: "4:3", type: "COMPONENT", name: "_private", width: 1 });
  const page = node({ id: "0:1", type: "PAGE", name: "P", children: [set, priv] });
  const r = (await runLib(fakeFigma([page]), "return await libraryAssets();")) as LibraryAsset[];
  assert.deepEqual(
    r.map((x) => [x.kind, x.name, x.hidden]),
    [
      ["component set", "Toggle", false],
      ["component", "_private", true],
    ],
  );
});

test("libraryAssets: a component set lists the keys of its variants (variantKeys)", async () => {
  const on = node({ id: "4:2", type: "COMPONENT", name: "State=On", width: 1, key: "on-key" });
  const off = node({ id: "4:3", type: "COMPONENT", name: "State=Off", width: 1, key: "off-key" });
  const set = node({ id: "4:1", type: "COMPONENT_SET", name: "Toggle", key: "set-key", children: [on, off] });
  const solo = node({ id: "4:4", type: "COMPONENT", name: "Icon", width: 1, key: "icon-key" });
  const page = node({ id: "0:1", type: "PAGE", name: "P", children: [set, solo] });
  const r = (await runLib(fakeFigma([page]), "return await libraryAssets();")) as LibraryAsset[];
  assert.deepEqual(
    r.map((x) => [x.kind, x.key, x.variantKeys]),
    [
      ["component set", "set-key", ["on-key", "off-key"]],
      ["component", "icon-key", undefined],
    ],
  );
});

// The result check of an unpublish reads only statuses and keys: no digest (the digests of a large library take
// minutes), the same assets, keys, variant keys and statuses as the full read.
test("libraryAssets(false): statuses and keys of the same assets, no digest", async () => {
  const on = node({ id: "4:2", type: "COMPONENT", name: "State=On", width: 1, key: "on-key" });
  const set = node({
    id: "4:1",
    type: "COMPONENT_SET",
    name: "Toggle",
    key: "set-key",
    children: [on],
    status: "CURRENT",
  });
  const solo = node({ id: "4:4", type: "COMPONENT", name: "_Icon", width: 1, key: "icon-key" });
  const page = node({ id: "0:1", type: "PAGE", name: "P", children: [set, solo] });
  const full = (await runLib(fakeFigma([page]), "return await libraryAssets();")) as LibraryAsset[];
  const light = (await runLib(fakeFigma([page]), "return await libraryAssets(false);")) as LibraryAsset[];
  assert.deepEqual(
    light,
    full.map((x) => ({ ...x, digest: "" })),
  );
  assert.ok(full.every((x) => x.digest !== ""));
});

test("remoteAssets: remote main components and remote variables, deduplicated", async () => {
  const main = node({ id: "r:1", type: "COMPONENT", name: "Button", width: 5, key: "ck1", remote: true });
  const i1 = node({ id: "5:1", type: "INSTANCE", name: "i1", main });
  const i2 = node({
    id: "5:2",
    type: "INSTANCE",
    name: "i2",
    main,
    boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "VariableID:r:9" }] },
  });
  const page = node({ id: "0:1", type: "PAGE", name: "P", children: [i1, i2] });
  const figma = fakeFigma([page], [], [variable("VariableID:r:9", "brand/primary", { r: 0, g: 0, b: 1, a: 1 }, true)]);
  const r = (await runLib(figma, "return await remoteAssets();")) as RemoteAsset[];
  assert.deepEqual(
    r.map((x) => [x.kind, x.key, x.name]),
    [
      ["component", "ck1", "Button"],
      ["variable", "key-VariableID:r:9", "brand/primary"],
    ],
  );
});

// ---------- pure result checks ----------

const asset = (kind: string, id: string, status: LibraryAsset["status"], hidden = false): LibraryAsset => ({
  kind,
  id,
  name: `${kind} ${id}`,
  status,
  hidden,
  digest: `d-${id}`,
});

test("toPublish and toUnpublish select by status and hidden", () => {
  const all = [
    asset("component", "1", "CHANGED"),
    asset("component", "2", "CURRENT"),
    asset("component", "3", "UNPUBLISHED"),
    asset("component", "4", "UNPUBLISHED", true),
  ];
  assert.deepEqual(
    toPublish(all).map((a) => a.id),
    ["1", "3"],
  );
  assert.deepEqual(
    toUnpublish(all).map((a) => a.id),
    ["1", "2"],
  );
});

test("notPublished: a planned asset that is still CHANGED or missing is reported", () => {
  const planned = [asset("component", "1", "CHANGED"), asset("style paint", "2", "UNPUBLISHED")];
  assert.deepEqual(
    notPublished(planned, [asset("component", "1", "CURRENT"), asset("style paint", "2", "CURRENT")]),
    [],
  );
  assert.deepEqual(notPublished(planned, [asset("component", "1", "CHANGED")]), [
    'component "component 1": CHANGED',
    'style paint "style paint 2": missing',
  ]);
});

test("stillPublished: every published asset must be UNPUBLISHED after the unpublish", () => {
  const planned = [asset("component", "1", "CURRENT"), asset("variable", "9", "CURRENT")];
  assert.deepEqual(
    stillPublished(planned, [asset("component", "1", "UNPUBLISHED"), asset("variable", "9", "UNPUBLISHED")]),
    [],
  );
  assert.deepEqual(
    stillPublished(planned, [asset("component", "1", "UNPUBLISHED"), asset("variable", "9", "CURRENT")]),
    ['variable "variable 9": CURRENT'],
  );
});

test("assetBind: a variant replaced by a copy with a new key changes the bind (same digest)", () => {
  const set = { ...asset("component set", "4:1", "CHANGED"), key: "set-key", variantKeys: ["on-key", "off-key"] };
  const copy = { ...set, variantKeys: ["new-key", "off-key"] };
  assert.notDeepEqual(assetBind([set]), assetBind([copy]));
});

// The set digest lists the variants in layer order without their keys. Variants that swap content, names and places
// give the same digest; the keys in layer order show which variant has which key now.
test("assetBind: keys swapped between variants (same set digest) change the bind", () => {
  const set = { ...asset("component set", "4:1", "CHANGED"), key: "set-key", variantKeys: ["on-key", "off-key"] };
  assert.notDeepEqual(assetBind([set]), assetBind([{ ...set, variantKeys: ["off-key", "on-key"] }]));
});

test("assetBind: a component added after the plan changes the bind", () => {
  const a = [asset("variable collection", "c", "CURRENT")];
  const b = [...a, asset("component", "new", "UNPUBLISHED")];
  assert.notDeepEqual(assetBind(a), assetBind(b));
  // Order of the read does not matter.
  assert.deepEqual(assetBind([...b].reverse()), assetBind(b));
});

test("notUpdated: an item needs a remote asset of the same name, and each one must change", () => {
  const before: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    { kind: "variable", key: "v1", name: "brand/primary", collection: "Brand", digest: "x" },
  ];
  assert.deepEqual(notUpdated([{ name: "Button" }], before, [{ ...before[0]!, digest: "b" }]), []);
  assert.deepEqual(notUpdated([{ name: "Button" }], before, before), ['"Button" (component k1): not changed']);
  assert.deepEqual(notUpdated([{ name: "Brand" }], before, [{ ...before[1]!, digest: "y" }]), []);
  assert.deepEqual(notUpdated([{ name: "Icon" }], before, before), [
    '"Icon": no remote asset with this name in the file',
  ]);
});

test("pollUntil: stops at ok, or after the time with ok false", async () => {
  let t = 0;
  const clock = { now: () => t, sleep: (ms: number) => ((t += ms), Promise.resolve()) };
  let n = 0;
  const a = await pollUntil(
    () => Promise.resolve(++n),
    (v) => v === 3,
    { timeoutMs: 100, intervalMs: 10, ...clock },
  );
  assert.deepEqual(a, { value: 3, ok: true, tries: 3 });
  const b = await pollUntil(
    () => Promise.resolve(0),
    (v) => v === 1,
    { timeoutMs: 30, intervalMs: 10, ...clock },
  );
  assert.equal(b.ok, false);
  assert.equal(b.tries, 4);
});

// ---------- REST helpers ----------

test("restVersions: follows next_page of the same file only, and reports an incomplete list", async () => {
  const pages: Record<string, unknown> = {
    "https://api.figma.com/v1/files/K/versions?page_size=50": {
      versions: [{ id: "1", created_at: "t1", label: "a", description: null }],
      pagination: { next_page: "https://api.figma.com/v1/files/K/versions?page_size=50&after=1" },
    },
    "https://api.figma.com/v1/files/K/versions?page_size=50&after=1": {
      versions: [{ id: "2", created_at: "t2", label: null, description: "d" }],
      pagination: { next_page: "https://evil.example/v1/files/K/versions?x" },
    },
  };
  const seen: string[] = [];
  const fetcher = (u: string) => {
    seen.push(u);
    return Promise.resolve(pages[u] ?? { versions: [] });
  };
  const r = await restVersions("K", "t", fetcher);
  assert.deepEqual(
    r.versions.map((v) => [v.id, v.label]),
    [
      ["1", "a"],
      ["2", null],
    ],
  );
  // A next page that is not followed is not the end of the list: the list is incomplete.
  assert.equal(r.complete, false);
  assert.equal(seen.length, 2);
  const endless = (u: string) =>
    Promise.resolve({ versions: [{ id: u }], pagination: { next_page: `${u.split("&")[0] ?? u}&n=${seen.length}` } });
  assert.equal((await restVersions("K", "t", endless, 3)).complete, false);
});

test("restVersions: a relative or unknown next_page is incomplete; no next_page (or null) is the end", async () => {
  const one = { id: "1", created_at: "t1", label: "a", description: null };
  const run = (np: unknown) =>
    restVersions("K", "t", () => Promise.resolve({ versions: [one], pagination: { next_page: np } }));
  assert.equal((await run("/v1/files/K/versions?page_size=50&after=1")).complete, false);
  assert.equal((await run(42)).complete, false);
  assert.equal((await run(undefined)).complete, true);
  assert.equal((await run(null)).complete, true);
  // An empty page with a next page is not the end.
  const pages = [
    { versions: [one], pagination: { next_page: "https://api.figma.com/v1/files/K/versions?page_size=50&a=1" } },
    { versions: [], pagination: { next_page: "/v1/files/K/versions?page_size=50&a=2" } },
  ];
  let i = 0;
  assert.equal((await restVersions("K", "t", () => Promise.resolve(pages[i++] ?? { versions: [] }))).complete, false);
  const noPagination = await restVersions("K", "t", () => Promise.resolve({ versions: [one] }));
  assert.equal(noPagination.complete, true);
});

test("restDocDigest: key order does not matter; the version goes into the query; other fields are ignored", async () => {
  const urls: string[] = [];
  const a = await restDocDigest("K", "t", "v1", (u) => {
    urls.push(u);
    return Promise.resolve({ document: { a: 1, b: [1, 2] }, lastModified: "x", version: "1", styles: {} });
  });
  const b = await restDocDigest("K", "t", undefined, (u) => {
    urls.push(u);
    return Promise.resolve({ version: "2", styles: {}, document: { b: [1, 2], a: 1 }, lastModified: "y" });
  });
  assert.equal(a, b);
  assert.deepEqual(urls, [
    // geometry=paths: vector paths are in the digest.
    "https://api.figma.com/v1/files/K?geometry=paths&version=v1",
    "https://api.figma.com/v1/files/K?geometry=paths",
  ]);
  const c = await restDocDigest("K", "t", undefined, () => Promise.resolve({ document: { a: 2, b: [1, 2] } }));
  assert.notEqual(a, c);
});

test("remotePublishTimes: components, sets and styles by REST updated_at; variables null", async () => {
  const urls: string[] = [];
  const r = await remotePublishTimes(
    [
      { kind: "component", key: "c1", name: "B", digest: "" },
      { kind: "component set", key: "s1", name: "T", digest: "" },
      { kind: "style", key: "st", name: "S", digest: "" },
      { kind: "variable", key: "v", name: "V", digest: "" },
    ],
    "t",
    (u) => {
      urls.push(u);
      return Promise.resolve({ meta: { updated_at: `at ${u.split("/v1/")[1] ?? ""}` } });
    },
  );
  assert.deepEqual(r, [
    ["component", "c1", "at components/c1"],
    ["component set", "s1", "at component_sets/s1"],
    ["style", "st", "at styles/st"],
    ["variable", "v", null],
  ]);
  await assert.rejects(
    remotePublishTimes([{ kind: "component", key: "c1", name: "B", digest: "" }], "t", () => Promise.resolve({})),
  );
});

test("docDigest: a text decoration style change inside a component is seen", async () => {
  const file = (style: string) => {
    const text = node({ id: "6:2", type: "TEXT", name: "label" });
    Object.assign(text, {
      characters: "Go",
      textDecorationStyle: style,
      getStyledTextSegments: (fields: string[]) => [
        {
          characters: "Go",
          start: 0,
          end: 2,
          ...(fields.includes("textDecorationStyle") ? { textDecorationStyle: style } : {}),
        },
      ],
    });
    const comp = node({ id: "6:1", type: "COMPONENT", name: "Link", status: "CHANGED", children: [text] });
    return fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [comp] })]);
  };
  const a = (await runLib(file("SOLID"), "return await libraryAssets();")) as LibraryAsset[];
  const b = (await runLib(file("DOTTED"), "return await libraryAssets();")) as LibraryAsset[];
  assert.notEqual(a[0]?.digest, b[0]?.digest);
});

test("notPublished: CURRENT with another digest than planned is not done", () => {
  const planned = [asset("component", "1", "CHANGED")];
  assert.deepEqual(notPublished(planned, [{ ...asset("component", "1", "CURRENT"), digest: "other" }]), [
    'component "component 1": CURRENT, but its content changed after the plan',
  ]);
});

test("updateProblems: two components with the item name are ambiguous; variables of one collection are not", () => {
  const assets: RemoteAsset[] = [
    { kind: "component", key: "a", name: "Button", digest: "" },
    { kind: "component", key: "b", name: "Button", digest: "" },
    { kind: "variable", key: "v1", name: "c/1", collection: "Brand", digest: "" },
    { kind: "variable", key: "v2", name: "c/2", collection: "Brand", digest: "" },
  ];
  assert.match(updateProblems([{ name: "Button" }], assets)[0] ?? "", /ambiguous/);
  assert.deepEqual(updateProblems([{ name: "Brand" }], assets), []);
  assert.match(updateProblems([{ name: "Icon" }], assets)[0] ?? "", /no remote asset/);
});

test("notUpdated: an asset that is gone after the click is not proved", () => {
  const before: RemoteAsset[] = [{ kind: "component", key: "k1", name: "Button", digest: "a" }];
  assert.deepEqual(notUpdated([{ name: "Button" }], before, []), [
    '"Button" (component k1): not in the file after the click',
  ]);
});

test("saveWithVariables journals the variable digest with the id; journaledVariables finds it", async () => {
  const { saveWithVariables, journaledVariables } = await import("../src/version-vars.ts");
  const { journalDir } = await import("../src/policy.ts");
  const tab = { info: { fileName: "f" } } as never;
  const key = `K${Date.now()}`;
  const id = await saveWithVariables(
    tab,
    key,
    () => Promise.resolve("v-1"),
    () => Promise.resolve("dig-1"),
  );
  assert.equal(id, "v-1");
  assert.equal(journaledVariables(key, "v-1", journalDir()), "dig-1");
  // Digests before and after the save differ: no line (the version content is not known).
  let n = 0;
  await saveWithVariables(
    tab,
    key,
    () => Promise.resolve("v-2"),
    () => Promise.resolve(`d${n++}`),
  );
  assert.equal(journaledVariables(key, "v-2", journalDir()), undefined);
  // A failed read never stops the save.
  assert.equal(
    await saveWithVariables(
      tab,
      key,
      () => Promise.resolve("v-3"),
      () => Promise.reject(new Error("x")),
    ),
    "v-3",
  );
});

test("libraryAssets: a leadingTrim change of a text style changes its digest", async () => {
  const file = (trim: string) => {
    const f = fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [] })]);
    const style = {
      id: "S:body,",
      key: "body",
      type: "TEXT",
      name: "Body",
      fontSize: 14,
      leadingTrim: trim,
      getPublishStatusAsync: () => Promise.resolve("CHANGED"),
    };
    return { ...f, getLocalTextStylesAsync: () => Promise.resolve([style]) };
  };
  const a = (await runLib(file("NONE"), "return await libraryAssets();")) as LibraryAsset[];
  const b = (await runLib(file("CAP_HEIGHT"), "return await libraryAssets();")) as LibraryAsset[];
  assert.equal(a[0]?.kind, "style text");
  assert.notEqual(a[0]?.digest, b[0]?.digest);
});

test("libraryAssets: a swap of a nested instance to a look-alike component of another library changes the digest", async () => {
  const file = (key: string) => {
    const main = node({ id: "r:1", type: "COMPONENT", name: "Icon", width: 5, key, remote: true });
    const inst = node({ id: "8:2", type: "INSTANCE", name: "Icon", width: 5, main });
    const comp = node({ id: "8:1", type: "COMPONENT", name: "Button", status: "CHANGED", children: [inst] });
    return fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [comp] })]);
  };
  const a = (await runLib(file("libA-icon"), "return await libraryAssets();")) as LibraryAsset[];
  const b = (await runLib(file("libB-icon"), "return await libraryAssets();")) as LibraryAsset[];
  assert.notEqual(a[0]?.digest, b[0]?.digest);
});

test("variable values are not rounded in the digest: 0.4001 and 0.4002 differ", async () => {
  const file = (x: number) =>
    fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [] })], [variable("VariableID:9:1", "opacity", x)]);
  const a = (await runLib(
    file(0.4001),
    "return await sha(JSON.stringify(await variableRows(await idNames())));",
  )) as string;
  const b = (await runLib(
    file(0.4002),
    "return await sha(JSON.stringify(await variableRows(await idNames())));",
  )) as string;
  assert.notEqual(a, b);
});

test("unplannedChanges: a component that no item names and that changed is reported; variables are not", () => {
  const before: RemoteAsset[] = [
    { kind: "component", key: "k1", name: "Button", digest: "a" },
    { kind: "component", key: "k2", name: "Field", digest: "f" },
    { kind: "variable", key: "v1", name: "x", collection: "C", digest: "v" },
  ];
  const after: RemoteAsset[] = [
    { ...before[0]!, digest: "b" },
    { ...before[1]!, digest: "g" },
    { ...before[2]!, digest: "w" },
  ];
  assert.deepEqual(unplannedChanges([{ name: "Button" }], before, after), [
    'component "Field" (k2): changed but not in the plan',
  ]);
  assert.deepEqual(unplannedChanges([{ name: "Button" }, { name: "Field" }], before, after), []);
});

test("removedPublished: a published component renamed to a hidden name is removed by the next publish", () => {
  const published = [{ kind: "component" as const, key: "icon-key", name: "Icon" }];
  const local: LibraryAsset[] = [{ ...asset("component", "1", "CHANGED", true), key: "icon-key", name: ".Icon" }];
  assert.deepEqual(removedPublished(published, local), published);
  assert.deepEqual(removedPublished(published, [{ ...local[0]!, hidden: false }]), []);
});

// Live 2026-12-08 (a library file with 108 sets): REST /components lists each published variant (10662 of 10681
// components have containing_frame.containingComponentSet), but libraryAssets lists only the sets. A publish plan
// counted each published variant as removed.
const setAsset = (id: string, key: string, variantKeys: string[], hidden = false): LibraryAsset => ({
  ...asset("component set", id, "CURRENT", hidden),
  key,
  variantKeys,
});
const toggleRest = [
  { kind: "component set" as const, key: "set-key", name: "Toggle" },
  { kind: "component" as const, key: "on-key", name: "State=On" },
  { kind: "component" as const, key: "off-key", name: "State=Off" },
];

test("removedPublished: a published variant that is still in its set is not removed", () => {
  assert.deepEqual(removedPublished(toggleRest, [setAsset("4:1", "set-key", ["on-key", "off-key"])]), []);
});

test("removedPublished: a published variant deleted from its set is removed", () => {
  assert.deepEqual(removedPublished(toggleRest, [setAsset("4:1", "set-key", ["on-key"])]), [toggleRest[2]]);
});

test("removedPublished: a deleted set is removed with all its variants; a set with a hidden name too", () => {
  const other = setAsset("5:1", "other-key", ["other-on"]);
  assert.deepEqual(removedPublished(toggleRest, [other]), toggleRest);
  assert.deepEqual(removedPublished(toggleRest, [setAsset("4:1", "set-key", ["on-key", "off-key"], true)]), toggleRest);
});

test("notInFile: a published variant that is still in its set is in the file; a deleted one is not", () => {
  assert.deepEqual(notInFile(toggleRest, [setAsset("4:1", "set-key", ["on-key", "off-key"])]), []);
  assert.deepEqual(notInFile(toggleRest, [setAsset("4:1", "set-key", ["off-key"])]), [toggleRest[1]]);
  // A hidden set is still in the file (the unpublish lists it as a local asset).
  assert.deepEqual(notInFile(toggleRest, [setAsset("4:1", "set-key", ["on-key", "off-key"], true)]), []);
  assert.deepEqual(notInFile(toggleRest, []), toggleRest);
});

test("stillPublished: an asset gone from the file counts only when REST no longer lists its key", () => {
  const planned = [{ ...asset("style text", "S:1", "CURRENT"), key: "body" }];
  assert.deepEqual(stillPublished(planned, [], new Set(["body"])), [
    'style text "style text S:1": gone from the file, unpublish not proved',
  ]);
  assert.deepEqual(stillPublished(planned, [], new Set()), []);
  assert.equal(stillPublished(planned, []).length, 1);
});

test("fetchJsonWith: a 429 answer waits Retry-After and tries again", async () => {
  const waits: number[] = [];
  let n = 0;
  const fake = (() => {
    n++;
    return Promise.resolve(
      n < 3
        ? new Response("", { status: 429, headers: { "retry-after": "7" } })
        : new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
    );
  }) as unknown as typeof fetch;
  const r = await fetchJsonWith("https://api.figma.com/v1/x", "t", {
    fetch: fake,
    sleep: (ms) => (waits.push(ms), Promise.resolve()),
  });
  assert.deepEqual(r, { ok: 1 });
  assert.deepEqual(waits, [7000, 7000]);
  n = -10;
  await assert.rejects(
    fetchJsonWith("https://api.figma.com/v1/x", "t", { fetch: fake, sleep: () => Promise.resolve() }),
    /REST 429/,
  );
});

test("a swap between two local components with the same name changes the digest", async () => {
  const file = (key: string) => {
    const main = node({ id: "9:9", type: "COMPONENT", name: "_Icon", width: 5, key, remote: false });
    const inst = node({ id: "8:2", type: "INSTANCE", name: "_Icon", width: 5, main });
    const comp = node({ id: "8:1", type: "COMPONENT", name: "Button", status: "CHANGED", children: [inst] });
    return fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [comp] })]);
  };
  const a = (await runLib(file("icon-a"), "return await libraryAssets();")) as LibraryAsset[];
  const b = (await runLib(file("icon-b"), "return await libraryAssets();")) as LibraryAsset[];
  assert.notEqual(a[0]?.digest, b[0]?.digest);
});

test("remoteAssets: a new description of a remote variable changes its digest", async () => {
  const file = (description: string) => {
    const v = { ...variable("VariableID:r:9", "color/primary", { r: 0, g: 0, b: 1, a: 1 }, true), description };
    const i = node({
      id: "5:2",
      type: "INSTANCE",
      name: "i",
      main: node({ id: "7:7", type: "COMPONENT", name: "Local", key: "lk", remote: false }),
      boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "VariableID:r:9" }] },
    });
    return fakeFigma([node({ id: "0:1", type: "PAGE", name: "P", children: [i] })], [], [v]);
  };
  const a = (await runLib(file("old"), "return await remoteAssets();")) as RemoteAsset[];
  const b = (await runLib(file("new"), "return await remoteAssets();")) as RemoteAsset[];
  assert.notEqual(a[0]?.digest, b[0]?.digest);
});

// The restore digest without REST (EXPORT_DIGEST) sees
// a node replaced by a look-alike copy (other id) and a changed prototype setting; DOC_DIGEST (branch vs main, no ids)
// does not see the copy.
test("EXPORT_DIGEST sees a look-alike copy and overlayBackgroundInteraction; DOC_DIGEST does not see the copy", async () => {
  const { EXPORT_DIGEST } = await import("../src/gate-check.ts");
  const fig = (rectId: string, overlay: string) => {
    const rect = node({ id: rectId, type: "RECTANGLE", name: "r", width: 10 });
    const p = node({ id: "1:1", type: "PAGE", name: "P", children: [rect] });
    // The fake JSON_REST_V1 export: what REST gives for the page (ids and prototype fields).
    (p as unknown as { exportAsync: () => Promise<unknown> }).exportAsync = () =>
      Promise.resolve({
        document: {
          id: "1:1",
          type: "CANVAS",
          children: [{ id: rectId, type: "RECTANGLE", name: "r", overlayBackgroundInteraction: overlay }],
        },
        components: {},
        styles: {},
      });
    return fakeFigma([p]);
  };
  const run = (code: string, f: unknown) => new AsyncFunction("figma", code)(f) as Promise<{ digest: string }>;
  const plain = `const P = null;\n${DIGEST_LIB}\nreturn await docDigest();`;
  const exp = `const P = null;\n${EXPORT_DIGEST}`;
  assert.equal((await run(plain, fig("1:2", "NONE"))).digest, (await run(plain, fig("1:3", "NONE"))).digest);
  assert.notEqual((await run(exp, fig("1:2", "NONE"))).digest, (await run(exp, fig("1:3", "NONE"))).digest);
  assert.notEqual(
    (await run(exp, fig("1:2", "NONE"))).digest,
    (await run(exp, fig("1:2", "CLOSE_ON_CLICK_OUTSIDE"))).digest,
  );
  assert.equal((await run(exp, fig("1:2", "NONE"))).digest, (await run(exp, fig("1:2", "NONE"))).digest);
});

test("EXPORT_DIGEST sees a variable deleted and made again with the same name and value", async () => {
  const { EXPORT_DIGEST } = await import("../src/gate-check.ts");
  const fig = (varId: string) => {
    const p = node({ id: "1:1", type: "PAGE", name: "P", children: [] });
    (p as unknown as { exportAsync: () => Promise<unknown> }).exportAsync = () =>
      Promise.resolve({ document: { id: "1:1", type: "CANVAS", children: [] } });
    return fakeFigma([p], [variable(varId, "Gap", 8)]);
  };
  const run = (f: unknown) =>
    new AsyncFunction("figma", `const P = null;\n${EXPORT_DIGEST}`)(f) as Promise<{ digest: string }>;
  assert.notEqual((await run(fig("VariableID:1:2"))).digest, (await run(fig("VariableID:1:9"))).digest);
  assert.equal((await run(fig("VariableID:1:2"))).digest, (await run(fig("VariableID:1:2"))).digest);
});

test("journaledByTitle: only a document digest of the current formula counts (older lines: no digest)", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { testRoot } = await import("../src/paths.ts");
  const { journaledByTitle, DOCUMENT_DIGEST_FORMAT } = await import("../src/version-vars.ts");
  const dir = path.join(testRoot(), `jtitle-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const line = (id: string, fmt?: number) =>
    JSON.stringify({
      command: "version.variables",
      fileKey: "K",
      versionTitle: "Baseline",
      versionId: id,
      variablesDigest: "v",
      documentDigest: "d",
      time: "2026-12-06T00:00:00Z",
      ...(fmt !== undefined ? { documentDigestFormat: fmt } : {}),
    });
  fs.writeFileSync(path.join(dir, "2026-12-06.jsonl"), `${line("1")}\n${line("2", DOCUMENT_DIGEST_FORMAT)}\n`);
  const r = journaledByTitle("K", "Baseline", dir);
  assert.deepEqual(
    r.map((x) => [x.versionId, x.documentDigest ?? null, x.time]),
    [
      ["2", "d", "2026-12-06T00:00:00Z"],
      ["1", null, "2026-12-06T00:00:00Z"],
    ],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- Extended collections and collections with the same name ----------

function multiColFigma(cols: Record<string, unknown>[], vars: FakeVar[]) {
  const f = fakeFigma([], vars);
  const p = node({ id: "1:1", type: "PAGE", name: "P", children: [] });
  (p as unknown as { exportAsync: () => Promise<unknown> }).exportAsync = () =>
    Promise.resolve({ document: { id: "1:1", type: "CANVAS", children: [] } });
  f.root.children = [p];
  f.variables.getLocalVariableCollectionsAsync = () =>
    Promise.resolve(cols.map((c) => ({ getPublishStatusAsync: () => Promise.resolve("CHANGED"), ...c })) as never);
  return f;
}

test("a variable of the second collection with the same name changes its own asset digest", async () => {
  const col = (id: string) => ({
    id,
    name: "parity tokens",
    modes: [{ modeId: "1:0", name: "Light" }],
    hiddenFromPublishing: false,
  });
  const run = async (second: unknown) => {
    const a = variable("VariableID:1:1", "color/primary", { r: 0, g: 0, b: 1, a: 1 });
    const b = {
      ...variable("VariableID:2:1", "color/primary", second),
      variableCollectionId: "VariableCollectionId:2:0",
    };
    const f = multiColFigma([col("VariableCollectionId:1:1"), col("VariableCollectionId:2:0")], [a, b]);
    return (await runLib(f, "return await libraryAssets();")) as LibraryAsset[];
  };
  const blue = await run({ r: 0, g: 0, b: 1, a: 1 });
  const red = await run({ r: 1, g: 0, b: 0, a: 1 });
  const d = (l: LibraryAsset[], id: string) => l.find((x) => x.id === id)?.digest;
  assert.ok(d(blue, "VariableID:2:1"));
  assert.notEqual(d(blue, "VariableID:2:1"), d(red, "VariableID:2:1"));
  assert.equal(d(blue, "VariableID:1:1"), d(red, "VariableID:1:1"));
});

test("an override in an extended collection changes the publish digest, the document digest and the ids digest", async () => {
  const base = {
    id: "VariableCollectionId:1:1",
    name: "Brand",
    modes: [{ modeId: "1:0", name: "Light" }],
    hiddenFromPublishing: false,
  };
  const ext = (alpha: number) => ({
    id: "VariableCollectionId:3:0",
    name: "Brand A",
    isExtension: true,
    parentVariableCollectionId: "VariableCollectionId:1:1",
    rootVariableCollectionId: "VariableCollectionId:1:1",
    variableIds: ["VariableID:1:1"],
    variableOverrides: { "VariableID:1:1": { "3:1": { r: 0, g: 0, b: 1, a: alpha } } },
    modes: [{ modeId: "3:1", name: "Light", parentModeId: "1:0" }],
    hiddenFromPublishing: false,
  });
  const fig = (alpha: number) =>
    multiColFigma([base, ext(alpha)], [variable("VariableID:1:1", "color/primary", { r: 0, g: 0, b: 1, a: 1 })]);
  const lib = async (alpha: number) =>
    ((await runLib(fig(alpha), "return await libraryAssets();")) as LibraryAsset[]).find(
      (x) => x.id === "VariableCollectionId:3:0",
    )?.digest;
  assert.ok(await lib(0.6));
  assert.notEqual(await lib(0.6), await lib(0.8));
  // The digests that restore and merge bind (not journaled; the ids digest is a new journal field) see the override.
  const doc = async (alpha: number) =>
    ((await runLib(fig(alpha), "return await docDigest();")) as { digest: string }).digest;
  assert.notEqual(await doc(0.6), await doc(0.8));
  const { VARIABLE_IDS_DIGEST, VARIABLES_DIGEST, EXPORT_DIGEST } = await import("../src/gate-check.ts");
  const run = (code: string, alpha: number) => new AsyncFunction("figma", `const P = null;\n${code}`)(fig(alpha));
  assert.notEqual(await run(VARIABLE_IDS_DIGEST, 0.6), await run(VARIABLE_IDS_DIGEST, 0.8));
  // The journaled formulas stay as they were, so journal lines of earlier versions stay
  // valid (VARIABLES_DIGEST, EXPORT_DIGEST format 2); the override is in the ids digest of a new journal line.
  assert.equal(await run(VARIABLES_DIGEST, 0.6), await run(VARIABLES_DIGEST, 0.8));
  assert.deepEqual(await run(EXPORT_DIGEST, 0.6), await run(EXPORT_DIGEST, 0.8));
});

test("an alias moved to a variable with the same name in a same-name collection changes the publish digest", async () => {
  const col = (id: string) => ({
    id,
    name: "Palette",
    modes: [{ modeId: "1:0", name: "Light" }],
    hiddenFromPublishing: false,
  });
  const red = variable("VariableID:1:1", "color/primary", { r: 1, g: 0, b: 0, a: 1 });
  const blue = {
    ...variable("VariableID:2:1", "color/primary", { r: 0, g: 0, b: 1, a: 1 }),
    variableCollectionId: "VariableCollectionId:2:0",
  };
  const ext = (target: string) => ({
    id: "VariableCollectionId:3:0",
    name: "Brand A",
    isExtension: true,
    parentVariableCollectionId: "VariableCollectionId:1:1",
    variableOverrides: { "VariableID:1:1": { "3:1": { type: "VARIABLE_ALIAS", id: target } } },
    modes: [{ modeId: "3:1", name: "Light", parentModeId: "1:0" }],
    hiddenFromPublishing: false,
  });
  const alias = (target: string) => ({
    ...variable("VariableID:4:1", "color/link", { type: "VARIABLE_ALIAS", id: target }),
    variableCollectionId: "VariableCollectionId:4:0",
  });
  const lib = async (target: string) =>
    (await runLib(
      multiColFigma(
        [
          col("VariableCollectionId:1:1"),
          col("VariableCollectionId:2:0"),
          ext(target),
          { ...col("VariableCollectionId:4:0"), name: "Links" },
        ],
        [red, blue, alias(target)],
      ),
      "return await libraryAssets();",
    )) as LibraryAsset[];
  const d = (l: LibraryAsset[], id: string) => l.find((x) => x.id === id)?.digest;
  const a = await lib("VariableID:1:1");
  const b = await lib("VariableID:2:1");
  assert.notEqual(d(a, "VariableCollectionId:3:0"), d(b, "VariableCollectionId:3:0"));
  assert.notEqual(d(a, "VariableID:4:1"), d(b, "VariableID:4:1"));
});

test("saveWithVariables journals the variable ids digest when it is the same before and after the save", async () => {
  const { saveWithVariables, journaledVariableIds, journaledVariables } = await import("../src/version-vars.ts");
  const { journalDir } = await import("../src/policy.ts");
  const tab = { info: { fileName: "f" } } as never;
  const key = `KI${Date.now()}`;
  const vars = () => Promise.resolve("dig");
  await saveWithVariables(tab, key, () => Promise.resolve("v-1"), vars, { readIds: () => Promise.resolve("ids-1") });
  assert.equal(journaledVariableIds(key, "v-1", journalDir()), "ids-1");
  let n = 0;
  await saveWithVariables(tab, key, () => Promise.resolve("v-2"), vars, { readIds: () => Promise.resolve(`i${n++}`) });
  assert.equal(journaledVariables(key, "v-2", journalDir()), "dig");
  // Not stable during the save: null (undefined is a line of an earlier version).
  assert.equal(journaledVariableIds(key, "v-2", journalDir()), null);
  // The ids digest sees a variable made again with the same name and value (other id).
  const { VARIABLE_IDS_DIGEST } = await import("../src/gate-check.ts");
  const ids = (vid: string) =>
    new AsyncFunction("figma", `const P = null;\n${VARIABLE_IDS_DIGEST}`)(fakeFigma([], [variable(vid, "Gap", 8)]));
  assert.notEqual(await ids("VariableID:1:2"), await ids("VariableID:1:9"));
});

test("an ids digest that changes during the save is journaled as unstable (null)", async () => {
  const { saveWithVariables, journaledVariableIds } = await import("../src/version-vars.ts");
  const { journalDir } = await import("../src/policy.ts");
  const tab = { info: { fileName: "f" } } as never;
  const key = `KU${Date.now()}`;
  let n = 0;
  await saveWithVariables(
    tab,
    key,
    () => Promise.resolve("v-1"),
    () => Promise.resolve("dig"),
    {
      readIds: () => Promise.resolve(`i${n++}`),
    },
  );
  assert.equal(journaledVariableIds(key, "v-1", journalDir()), null);
  await saveWithVariables(
    tab,
    key,
    () => Promise.resolve("v-2"),
    () => Promise.resolve("dig"),
    {
      readIds: () => Promise.reject(new Error("no read")),
    },
  );
  assert.equal(journaledVariableIds(key, "v-2", journalDir()), null);
});

// Two variables with the same collection and variable name (two collections
// with one name) had one canonical name, so an alias moved from one to the other did not change DOC_DIGEST and the
// merge plan saw no change. Ambiguous names now carry the key.
test("docDigest sees an alias moved between two variables with the same name", async () => {
  const file = (target: string) => {
    const rect = node({
      id: "3:1",
      type: "RECTANGLE",
      name: "bg",
      width: 10,
      fills: [{ type: "SOLID", color: { r: 0.5, g: 0, b: 0 } }],
      boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: target }] },
    });
    const page = node({ id: "0:1", type: "PAGE", name: "Page 1", children: [rect] });
    return fakeFigma(
      [page],
      [
        variable("VariableID:9:1", "Gap", { r: 1, g: 1, b: 1, a: 1 }),
        variable("VariableID:9:2", "Gap", { r: 0, g: 0, b: 0, a: 1 }),
      ],
    );
  };
  const a = (await runLib(file("VariableID:9:1"), "return await docDigest();")) as { digest: string };
  const b = (await runLib(file("VariableID:9:2"), "return await docDigest();")) as { digest: string };
  assert.notEqual(a.digest, b.digest);
  // The journaled formula (VARIABLES_DIGEST) does not change.
  const v = await runLib(file("VariableID:9:1"), "return JSON.stringify(await variableRows(await idNames()));");
  assert.doesNotMatch(String(v), /key-VariableID/);
});

// the key was added to the name as text ("Accent:<key>"), so a style named "Accent:<key of the
// first Accent>" got the same canonical value as the first Accent, and a move of a fill style between them was not seen.
test("a style named like a disambiguated name stays distinct", async () => {
  const style = (id: string, name: string) => ({
    id,
    key: `key-${id}`,
    type: "PAINT",
    name,
    paints: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }],
  });
  const styles = [style("S:1", "Accent"), style("S:2", "Accent"), style("S:3", "Accent:key-S:1")];
  const file = (styleId: string) => {
    const rect = node({ id: "3:1", type: "RECTANGLE", name: "bg", width: 10 });
    Object.assign(rect, { fillStyleId: styleId });
    const page = node({ id: "0:1", type: "PAGE", name: "Page 1", children: [rect] });
    return { ...fakeFigma([page]), getLocalPaintStylesAsync: () => Promise.resolve(styles) };
  };
  const a = (await runLib(file("S:1"), "return await docDigest();")) as { digest: string };
  const b = (await runLib(file("S:3"), "return await docDigest();")) as { digest: string };
  assert.notEqual(a.digest, b.digest);
});

// The publish digest of an asset (libraryAssets) and the
// document digest of a no-token version (exportDigest) still named two same-name variables one way, so a binding moved
// between them was not seen. All digests use the unambiguous names now (the journaled document digest has format 3).
test("asset and export digests see a binding moved between two same-name variables", async () => {
  const file = (target: string) => {
    const comp = node({
      id: "2:1",
      type: "COMPONENT",
      name: "Button",
      width: 10,
      status: "CHANGED",
      fills: [{ type: "SOLID", color: { r: 0.5, g: 0, b: 0 } }],
      boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: target }] },
    });
    const page = node({ id: "0:1", type: "PAGE", name: "Page 1", children: [comp] });
    return fakeFigma(
      [page],
      [
        variable("VariableID:9:1", "color/primary", { r: 1, g: 1, b: 1, a: 1 }),
        variable("VariableID:9:2", "color/primary", { r: 0, g: 0, b: 0, a: 1 }),
      ],
    );
  };
  const assets = async (t: string) =>
    ((await runLib(file(t), "return await libraryAssets();")) as LibraryAsset[]).find((x) => x.kind === "component")
      ?.digest;
  assert.notEqual(await assets("VariableID:9:1"), await assets("VariableID:9:2"));
  // a paint style whose color is bound to one of the two variables (the page export itself has raw ids).
  const withStyle = (t: string) => {
    const f = file("VariableID:9:1");
    const page = f.root.children?.[0] as unknown as Record<string, unknown>;
    page["exportAsync"] = () => Promise.resolve({ id: "0:1" });
    const style = {
      id: "S:1",
      key: "skey",
      type: "PAINT",
      name: "Accent",
      paints: [
        { type: "SOLID", color: { r: 1, g: 0, b: 0 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: t } } },
      ],
    };
    return { ...f, getLocalPaintStylesAsync: () => Promise.resolve([style]) };
  };
  const exp = async (t: string) =>
    ((await runLib(withStyle(t), "return await exportDigest();")) as { digest: string }).digest;
  assert.notEqual(await exp("VariableID:9:1"), await exp("VariableID:9:2"));
  const { DOCUMENT_DIGEST_FORMAT } = await import("../src/version-vars.ts");
  assert.equal(DOCUMENT_DIGEST_FORMAT, 3);
});

test("SAME_NAMES tells a file with same-name items", async () => {
  const two = fakeFigma(
    [node({ id: "0:1", type: "PAGE", name: "P", children: [] })],
    [
      variable("VariableID:9:1", "Gap", { r: 1, g: 1, b: 1, a: 1 }),
      variable("VariableID:9:2", "Gap", { r: 0, g: 0, b: 0, a: 1 }),
    ],
  );
  const one = fakeFigma(
    [node({ id: "0:1", type: "PAGE", name: "P", children: [] })],
    [variable("VariableID:9:1", "Gap", { r: 1, g: 1, b: 1, a: 1 })],
  );
  const q = "return (await uniqueNames()) !== (await idNames());";
  assert.equal(await runLib(two, q), true);
  assert.equal(await runLib(one, q), false);
});
