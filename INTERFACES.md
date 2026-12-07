# figma-headless-cli core interfaces

These interfaces connect the core to the compatibility layer and other callers.

## 1. Register an operation

- Contract first: add the operation to `spec/main.tsp` (or to the compat OpenAPI part) with `x-figma-headless-cli-class` (`read`, `write`, `gate`, `session`, `by-flag`) and `x-figma-headless-cli-implemented`. Run `npm run spec`.
- Code: an `OpDef` (`src/ops.ts`):

```ts
interface OpDef {
  id: string; // operationId, for example "variables.list"
  route: string; // HTTP path of the daemon, for example "/variables/list" or "/tools/figma_get_status"
  cls: "read" | "write" | "gate" | "session" | "by-flag";
  implemented: boolean;
  daemon: boolean; // false: CLI only (auth.login)
  needsUrl: boolean; // true: input.url is a Figma file URL, checked before the daemon
  run(ctx: OpCtx, input: Record<string, unknown>): Promise<OpResult>;
}
interface OpResult {
  data: unknown;
  warm?: boolean;
  multiplayerFrames?: number;
  queuedMs?: number;
}
```

- Core lists: `CORE_OPS` (`src/ops.ts`), `UI_OPS`, `UI_OPS_2`, `GATE_OPS` (`src/ui-ops.ts`).
- Compat: export `COMPAT_OPS: OpDef[]` from `compat/src/ops.ts`. `src/registry.ts` imports it only if the file exists.
- Light CLI table: export `compatMeta(): OpMeta[]` from `compat/src/meta.ts` (no browser import). `src/optable.ts` adds it only if the file exists. The core part of the light table is generated from `spec/openapi.yaml` (`src/optable.gen.ts`, `scripts/gen-optable.ts`; `npm run spec:check` checks it), and `src/registry.ts` joins the handlers (id and run only) to the table by id. `test/contract.test.ts` checks that the registry, the light table and `spec/openapi.yaml` list the same operations with the same route, class and flags.

## 2. Run in a file tab

```ts
inTab(ctx, input, async (tab) => { ... })      // src/ops.ts: one tab per file, one queue per file
readScript(tab, body, params, { maxBytes?, membrane? })   // read class, membrane on, no hold (named reads)
evalInTab(tab, { code, cls, expectFileKey?, maxBytes?, membrane?, hold?, timeoutSec? })  // src/tabs.ts
```

- Read class: membrane around `figma` (writes throw). User scripts (`plugin eval --class read`) also get the hold of multiplayer frames (`src/editgate.ts`): a held edit frame gives `READ_VIOLATION`.
- `ctx.noWait` (header `X-Figma-Headless-Cli-Wait: no`): `inTab` throws `BUSY` if the file has a running or queued call.
- Navigation: only `gotoFigma(page, url, timeoutMs)` (`src/browser.ts`). It checks the access block, takes a slot of the navigation rate guard (`src/navguard.ts`) and stops at a CDN block page. Do not call `page.goto` directly. Reuse the tab of `inTab`. Do not open extra tabs for a check.
- A held read (`plugin eval --class read`) closes its tab at the end, with the multiplayer hold and the REST guard still on, so that background work of the script can not send. The next call on that file opens the tab again: one navigation, one slot of the rate guard. Named reads keep their tab.

## 3. Write

```ts
withWrite(tab, input, command, async (w) => ({ data, summary, scriptSha256? }))   // src/ops.ts
writeScript(w, body, params, maxBytes?)                                          // class write, journal hash
```

`withWrite` does these steps in this order:

1. `input.write === true` and `input.label` (3+ characters).
2. `assertWritable(target, expectFileKey, DENY_KEYS, input.workFile === true)`: a work file only with `workFile`; `workFile` on another file is `USAGE`; branch main key; `figma.fileKey` = `input.expectFileKey`.
3. Not a work file: `assertAllowedTarget`: scratch keys, test folder or released keys of the user config (`src/config.ts`). The proof comes from `policyLocation` (`src/location.ts`): REST `/v1/files/:key/meta` folder name, else a new tab. A positive proof is cached 10 minutes per file key. A work file needs no location proof; during its write `tab.workFileKey` is set, and `evalInTab` removes only that key from the in-page deny list of write scripts with the same `expectFileKey`.
4. The intent line in the journal.
5. A version before the first write of the batch (file + label).
6. The write, then the result line.

An error during the write carries `opId` and `mayHaveApplied`. Do not write to Figma outside `withWrite`.

## 4. Gate

```ts
runGate(tab, input, spec: GateSpec, ctx)   // src/ui-ops.ts; ctx is required for a spec with versionTargetUrl
interface GateSpec {
  action: string;
  destructive?: true;                            // owner approval: the confirm needs input.ownerWord
  params(input): unknown;                       // bound to the code with file and action
  plan(tab, input, ctx?): Promise<GatePlanPart>; // facts from the file, up to the confirm control, no confirm; bind = the facts
  // In this order: re-read the plan facts and call check(current) (CONFIRM_INVALID if they changed), then
  // await beforeClick() (it saves the version; without it runGate fails after the click), then clickConfirm, then verify
  // the result from the file (src/gate-check.ts: digests, publish status, REST). done: true only when verified.
  confirm(tab, input, check: (current: unknown) => void, beforeClick: () => Promise<void>, ctx?):
    Promise<{ done: boolean; notes: string[]; verify?: Record<string, unknown> }>;
  versionTargetUrl?(tab): string | undefined;   // the file that changes, if not this tab's file (merge: the main file)
  close(tab): Promise<void>;
}
clickConfirm(page, role, exactName)             // the only way to click a confirm control
```

- Input: `plan: true` or `confirm: "<code>"`, plus `expectFileKey` and `label`. On a work file also `workFile: true`, and the confirm needs `ownerWord` for every gate (`assertOwnerWord(g, input, workFile)`).
- Codes (`src/policy.ts`): `issueCode(fileKey, action, params)`, `consumeCode(code, fileKey, action, params)`. A code is good for 15 minutes and one use. The file is `<tool home>/gates.json` (0600).
- `runGate` checks the deny list and the allowed target before any click, and writes the plan and the confirm step to the journal.
- Facts (`src/gate-check.ts`): `DOC_DIGEST`, `LIBRARY_ASSETS`, `REMOTE_ASSETS` (in-page scripts, read class), `restVersions`, `restDocDigest`, `remotePublishTimes` (REST, token `FIGMA_ACCESS_TOKEN`). The gate specs read them through `gateIo` (`src/ui-ops.ts`); tests replace `gateIo` (test/gate-specs.test.ts).

## 5. Journal and caller

- `appendJournal(entry)` writes one JSON line to `<journal directory>/<date>.jsonl`. It adds `caller` from the request (header `X-Figma-Headless-Cli-Caller`, `src/caller.ts`).
- `saveScript(code)` saves a script by its sha256 next to the journal. Never put script text or secrets into a journal line.

## 6. HTTP server

- `src/daemon.ts`: 127.0.0.1 only, bearer token from `<tool home>/daemon.json` (0600), routes = `OpDef.route` of all daemon operations, body limit 20 MB, error envelope `CliError` with the HTTP status of `httpStatusFor(code)`.
- Request headers: `Authorization: Bearer <token>`, `X-Figma-Headless-Cli-Caller: <name>`, `X-Figma-Headless-Cli-Wait: no`.
- To add routes, add operations (section 1). Do not add other HTTP handlers.

## 7. Errors

Use `CliFailure(code, message, details)` (`src/errors.ts`). The codes are the `ErrorCode` enum of the spec. Add a new code to both. Messages never carry a URL query (`errorEnvelope` removes them).
