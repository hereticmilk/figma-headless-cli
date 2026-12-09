# Changelog

## 0.1.4 (2026-12-09)

Docs only. The source code (`src/`, `compat/src/`) is the same as in 0.1.3.

- The README has a new tagline: "Headless Figma automation for CI, scripts, and agents." The first paragraph puts the design system lifecycle first: publish, merge, diff and restore from scripts, CI and agents.
- The Features table of the README has a new row "Writes from your own scripts and CI, headless".
- [docs/comparison.md](docs/comparison.md) has a note on the official Figma MCP server (checked on 2026-12-09): it writes with no Figma Desktop and no plugin on some plans, but only apps from the Figma MCP catalog can connect, it limits read tool calls, and it has no library publish, accept library updates, branch merge, version restore or diff.
- The cover image has the new second line.

## 0.1.3 (2026-12-09)

- `library.publish --confirm` waits after the click until Figma ends the publish (the dialog step "Assembling components, styles, and variables", then the toast "Publishing library <n> / <m>"), and only then checks the result and closes the tab. Before, the check ran for 120 s and then the tab closed: on a large library (the Design Kit, 4760 local assets) the dialog still assembled the publish, and nothing was published. A publish that does not end in 4 hours, a counter that does not move for 15 minutes, or a dialog that shows no work 60 s after the click gives `done: false` with `verify.run`. The CLI and the MCP server wait 4 hours longer for a publish confirm. When the publishing tab still shows assets as not published after the 120 s check, the confirm opens the file again and checks there (live: after a publish of 9840 components the publishing tab showed 19 sets as changed, and a new tab showed all as published). The daemon protocol is 7: a new client refuses a daemon of protocol 6, which closes the tab 120 s after the click (run `figma-headless-cli session stop`, then call again).
- `library.publish` and `library.unpublish`: a published variant of a component set that is still in the file is no longer counted as removed or as "not in the file". REST lists each published variant by its own key, and the local list had only the set, so a plan on a library with variants listed each published variant as removed (and asked for the owner's words for it). A variant that is deleted from its set, and a deleted set with its variants, still count as removed. The bind of both gates now has the variant keys of each set in layer order: a variant replaced by an exact copy (new key, same content), or keys swapped between variants that swap content and places, between the plan and the confirm gives `CONFIRM_INVALID`.
- `library.publish` and `library.unpublish`: the facts of the plan and of the checks before the click read REST first and the file last, so an edit of the file during the REST read (for example a variant replaced by an exact copy) changes the bind and gives `CONFIRM_INVALID`.
- `library.unpublish`: a key that REST still lists for a local asset that is not published by its Plugin API status (for example the set and its variants after a partial unpublish) is an item "unpublish (still listed by REST)". Before, such a set was not an item, and the result check passed while REST still listed it. With a token, the result check now needs REST to list no published key at all (also a key that REST lists first after the click). The result check also needs every local asset to have the Plugin API status UNPUBLISHED, also an asset that was not published in the plan (a publish after the click), and each pass reads the Plugin API statuses (statuses and keys only, without digests, so that a status that Figma sets a moment after the click is read again in time on a large library), then REST once (that REST read runs to its end also after the poll deadline); when REST lists no key and a status still shows a publish, the statuses are read once more. A publish by another editor during the check can pass it: [Known limitations](docs/operations.md#known-limitations).

## 0.1.2 (2026-12-08)

- `library.publish` gives `done: true` when the publish dialog, opened again after the click, shows only "Unchanged (<n>)". Before, a good publish gave `done: false` with the status `unverified`.
- The README has a cover image.

## 0.1.1 (2026-12-08)

- Install with Homebrew: `brew install hereticmilk/tap/figma-headless-cli`. The README shows the command.

## 0.1.0 (2026-12-07)

First release. The known limits of this version: [Known limitations](docs/operations.md#known-limitations).

### Changed (API)

- A bridge tool that reports an error (`isError` in its result) now gives the error envelope `TOOL_ERROR` (`ok: false`, HTTP 502, CLI exit code 1). Before, the answer was `ok: true` with HTTP 200 and exit code 0, so a script went on after a failed write. `error.details.result` holds the tool result (with the write journal in `_meta`); a gate confirmation also has `error.details.gate`; `error.details.mayHaveApplied` is `true` for a write or a gate confirmation (check the file before a retry). MCP returns the tool result with `isError: true`, as before; a write adds a text block and `_meta["figma-headless-cli/mayHaveApplied"]`, and a gate confirmation keeps `{...gate, result}` with `mayHaveApplied`.
- The version list of the REST API (`version.restore` checks) is incomplete when a next page is present but not an accepted URL, also on an empty page. Before, such a list counted as complete.
- The daemon file has `protocol: 7` (2: `TOOL_ERROR` and version ids; 3: `BUSY` with `details.failStop` after a fail-stop; 4: `library.publish` always needs `ownerWord`, and the daemon file has `mcpApps`; 5: no version save and no write script after the client left (a gate click after the saved backup version still runs), and `session status` gives `restSource`; 6: the setting `unattendedPublish`; 7: a `library.publish` confirm waits until Figma ends the publish). A client refuses a daemon without it or with another value (`CONFIG_MISMATCH`); `session status` and `session stop` still work. A client that sends `X-Figma-Headless-Cli-Protocol` with another value (also `2` to `6`) gets `CONFIG_MISMATCH`. The daemon file also has `mcpApps`: the `ENABLE_MCP_APPS` of the daemon, which the MCP tool list follows.

- Daemon answers no longer have `meta.peakRssMiB` (it was a process-table scan in each answer, reported as a peak). `session status` gives `rssMiB` (one scan); `auth login` keeps the sampled peak. `meta.browser.channel` is the channel of the session (`chromium` with `FIGMA_HEADLESS_CLI_CHANNEL=chromium`; before, always `chrome`).

- `version.list` entries: `label` is required and `id` is optional. With a REST token the list comes from the REST API: `id` is the real version id, `createdAt` the time, `label` is empty for an unnamed version, `fragile` is `false`. Without a token (or when the REST list fails, for example HTTP 403) the list comes from the panel as before, with no `id` (before, `id` was a copy of the label) and a note about rows without a readable title.
- HTTP request bodies: invalid JSON, a body that is not a JSON object (array, string, number, `null`) and a body larger than 20 MiB give `USAGE` (HTTP 400) with a JSON envelope. Before, invalid JSON gave `INTERNAL` (HTTP 500), an oversized body a reset of the connection, and an array or a primitive ran the operation with an empty input.

- The CLI option "--json" is removed (it had no effect; the output is always JSON): it now gives `USAGE`. `figma-headless-cli call` refuses options other than `--input`, `--raw`, `--caller` and `--no-wait` (before, they were ignored). `figma-headless-cli help` takes no argument (before, `help version` printed the help; now `USAGE`, exit code 2). `figma-headless-cli serve` takes only `--idle <seconds>`, a whole number of 1 or more (before, other arguments were ignored and `--idle 0.5` was accepted).
- The navigation rate limit variables (`FIGMA_HEADLESS_CLI_NAV_MIN_MS`, `FIGMA_HEADLESS_CLI_NAV_MAX_10MIN`, `FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS`, `FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN`, `FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN`) apply only in the test runs of the package.
- `nav-log.jsonl` (navigation trace) is written only with `FIGMA_HEADLESS_CLI_NAV_TRACE=1`; before, on every navigation.

### Changed (behavior)

- New setting "publish without a person": the config field `unattendedPublish` (default `false`) or the environment variable `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH` (`1`/`true`, `0`/`false`; it overrides the config). When it is on, a `library.publish` confirm with the plan code needs no `ownerWord`, for example in CI. The plan, the bind checks, the version before the click and the check after the click do not change. The plan still says when the publish removes published assets. The journal lines of the confirm have `unattendedPublish: true` and `unattendedPublishSource` (`config` or `env`). It does not change other gates: `library.unpublish`, `branch.merge` and the other destructive gates still need `ownerWord`, and every gate on a work file still needs it, also `library.publish`. The setting is part of the config hash.

- `figma_audit_design_system` and `figma_audit_design_system_report` without `fileUrl` audit the session file of the caller (the file of its `figma_navigate`), and give `USAGE` without one; `ds_dashboard_refresh` without `fileUrl` refreshes the file of the caller's last successful audit. Before, they used the file that any client of the shared upstream registered or audited last.
- A version save (a batch version, a gate version) does not start after the client of the request closed its connection (for example the CLI timed out): `VERSION_FAILED`, and the write or the gate click does not run. A write script does not start after the client left either (`BUSY`). Before, the daemon went on and saved the version later, and a retry of the client saved a second one. The check runs only before the version save and before each write script: a gate confirm whose client leaves after its backup version was saved still checks the plan again and clicks. When the answer to a write or a gate confirm is lost, read the file and the journal before a retry.
- Without a REST token, the version before a batch of writes or before a gate confirm needs a stable document digest: a failed digest read, or a digest that changed during the save (another edit), gives `VERSION_FAILED` (with `details.versionId` when the version was saved); the write or the click does not run, and the next call saves a new version. Before, the write ran and a restore of that version without a token was unverified. On a large file whose digest read times out, use a REST token.
- A call to a running daemon sends the operation only (no `/session/status` request first). A refused connection or a stopping daemon makes the client start a new daemon, as before.
- The daemon stops on an unexpected uncaught error (before, it logged it and served on). The egress proxy still handles its socket errors. The next call starts a new daemon.
- Gate result checks, the REST reader, the readiness wait of the bridge and the navigation guard have one deadline per operation: no new read, click or page load after it. A started read or click ends normally. Exception: the check of `version.restore` reads the document and the variables as a pair, so a check pass that started before the deadline also reads the variables, and the reopen of the file after an applied restore runs without the deadline (its own timeouts apply).
- A failed setup of a bridge UI page or of the browser session closes what it opened.

### Fixed (core)

- A write or a gate by the canonical branch URL `/design/<main>/branch/<branch>/` over a tab that the short URL `/design/<branch>/` opened opens the canonical URL first. Before, it gave `DENIED_FILE` ("open the canonical URL") until the tab closed. A tab of the canonical URL also serves a later short URL.
- `library.publish`: the plan, the confirm and the result check wait for the publish dialog to load up to the time limit of the operation (`timeoutSec`, default 90 s). A dialog that still loads then gives `EDITOR_TIMEOUT`. Before, the wait ended after about 20 s and a dialog that still loaded could give "Nothing to publish".
- `bindings audit` and `bindings clean`: `--page-name` and `--root` together give `USAGE`; a page name that names two pages gives `USAGE` (give the page id with `--root`). The audit answer has `pageIds`. The clean plan hash binds the page id, and the unbind checks the page id. The unbind removes a binding only when a planned kind still holds after the variable lookup.
- Each backup version that the tool saves by itself (before a batch of writes or a gate confirm) has a unique title: `Before <what>: <label> #<tag><versionSuffix>` (6 random hexadecimal characters). Before, two batches with the same label saved two versions with one title, and a restore by that title refused both. The journal line of the version save has `versionTitle`; a gate confirm names the backup version in its notes. A version of `version save --title` keeps the given title: give a new title for each run to restore it by title.
- `version.list` without a token gives titles and descriptions as the panel shows them (quotes and backslashes were escaped before).
- `branch.merge`: a layer named like a change badge (for example `Edited`) stays in the change list; a change card that can not be read makes the plan not possible.
- `library.publish`: the plan facts see the override values of an extended variable collection and the ids of alias targets; a collection is matched by id, not by name. A code of an earlier version needs the owner's words before it is used.
- `version.restore`: the journal keeps a digest of the variables with their ids (`variableIdsDigest`) for each saved version; the restore plan binds it, and the result check needs it when it is journaled (`verify.variableIds`). The journaled digests of earlier versions keep their formula.
- `variables.setValues`: a value that differs from the stored value only a little (for example alpha 0.500 and 0.501) is written; before, it counted as `already`.
- `library.acceptUpdates`: an update of a library variable is `unverified` in the plan and in the result (no REST publish time for variables).
- `library.unpublish`: a file name with a guarded word (for example `Shared Components`) no longer refuses the plan.
- The publish result check reads `No changes` and `No new changes` as nothing left to publish.
- `file create` in the test folder checks the folder id and name of the opened page before any search or click.
- `auth login` with a bad `FIGMA_HEADLESS_CLI_HOME` gives the `USAGE` envelope (exit code 2).
- The egress proxy closes an HTTP answer that the server cut before its end.
- A tab open keeps a ready tab when the send wrapper install has no time left; each step of a read before and after the script has the time limit of the script (a hung page closes its tab).

### Package

- The npm package has this `CHANGELOG.md` and no longer has the figdiff merge engine (`figdiff/src/inspect/merge.ts`, `merge-render.ts`: no command used them).
- `npm run check` runs all checks without a browser (three typecheck projects, lint, format, unit, compat and figdiff tests); `npm run release:check` adds the browser tests and the package test.

### MCP

- The bridge sends `SELECTION_CHANGE` and `PAGE_CHANGE` to the upstream server only when the page id or the ids of the selected nodes of the file changed; a resize or a rename is not such a change (`figma_get_status` can then show an old name). Before, each bridge call sent them, and the upstream server made that file its active file, so a later call without a file argument could read another file.
- A daemon that cannot start (`DAEMON_UNAVAILABLE`) or runs with another config or version (`CONFIG_MISMATCH`) now gives a tool result with `isError: true` and the error envelope in `content`. Before, the call failed with a JSON-RPC error (-32603).

### Update

After an update, stop the running daemon (`figma-headless-cli session stop`) and reconnect each MCP server. An MCP server of the old version that stays connected reads the new error envelopes as old ones.
