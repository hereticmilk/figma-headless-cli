# figma-headless-cli compat: the Desktop Bridge tools without Figma Desktop

This module gives every tool of figma-console-mcp 2.5.1 (160 tools) through figma-headless-cli. Each tool keeps its name, its input schema and its output. It needs no Figma Desktop and no plugin. The tools are daemon operations (`POST /tools/<name>`), CLI operations (`figma-headless-cli call <name>`) and MCP tools (`bin/figma-headless-cli-mcp`).

## How it works (Way A)

```text
agent -> figma-headless-cli daemon (core classes, queue, journal)
           -> upstream figma-console-mcp 2.5.1 (pinned npm package, child over stdio, unchanged)
                -> WebSocket -> ui.html in a blank headless page (Node routes the socket; no browser network)
                     -> Node relay -> code.js in the main world of the Figma tab (shim for figma.ui, showUI, clientStorage)
                          -> page `figma` (Plugin API)
```

- `src/upstream.ts`: starts the upstream with its own `HOME` and `TMPDIR` in `<tool home>/compat/upstream/` and `FIGMA_WS_HOST=127.0.0.1`. The port is outside 9223-9232 (random in 20000-59990, `FIGMA_HEADLESS_CLI_COMPAT_PORT` sets it). Reason: the owner's Desktop Bridge plugin scans 9223-9232 and connects to every server there. At start the upstream copies its plugin to `~/.figma-console-mcp/plugin`.
- `src/host.ts`: code.js runs with a shim `figma`. Reads go through the read-only membrane of the core. Only a write-class command switches the shim to the raw `figma`. code.js gets its own `console`.
- `src/runtime.ts`: one runtime per browser context. The first bridge call starts it. Every plugin command runs through the core `evalInTab` in the queue of its tab. A command runs in write class only when a write call is in flight for that file. All other commands run in read class: the membrane, and the edit hold for script text.
- `src/ops.ts`: `COMPAT_OPS` (registered by the core `src/registry.ts`). Write tools: one core `withWrite` per target file (deny list, test-folder proof, version before the first write, journal). Gate tools: core `runGate` with `plan` / `confirm`. `figma_navigate` opens the file headless and pins it. `figma_call` has the class of its inner tool.
- `src/classes.ts`: the class of each tool. `src/openapi.ts`: the OpenAPI of the bridge tools and the merged contract. `src/mcp.ts`: the MCP server. `src/reference.ts`: `docs/REFERENCE.md`.

## Classes of the 160 tools

84 read, 72 write, 4 gate (`figma_post_comment`, `figma_delete_comment`, `figma_publish_code_connect`, `figma_unpublish_code_connect`). Rules: `src/classes.ts`. Write tools that delete (owner may make some of them gates): `DELETE_TOOLS` in `src/classes.ts`.

## Without a REST token

In no-token mode (`docs/NO-TOKEN.md`) the upstream child starts with the preload `src/rest-shim.ts` and a placeholder token. The preload sends every request to `https://api.figma.com/` to the emulator `src/rest-emulator.ts` in the daemon (loopback, secret). The emulator answers files, nodes, images, styles, components and component sets from the open page; other endpoints give `501 NEEDS_TOKEN`. The REST-only tools (`REST_ONLY_TOOLS` in `src/ops.ts`) give `NEEDS_TOKEN` before any call. Live checks: `scripts/notoken-live.ts`, `scripts/notoken-compare.ts`.

## Compact output

Read tools give the compact form by default (`../docs/COMPACT.md`); `raw: true` gives the MCP result of the upstream unchanged. The MCP server keeps the typed blocks. Field-level check: `scripts/compact-check.ts` over `scripts/parity-suite.ts --save` captures.

## Own additions

- `figma_cli_select_nodes { nodeIds, fileKey? }` (write class: a selection change sends a multiplayer frame): sets the selection, so that the bridge tools that fall back to the selection see it.
- Change events: the page `figma` fires no documentchange, nodechange, stylechange, selectionchange or currentpagechange events (probe 2026-12-03). The host compares a snapshot of the document after each write command and before `figma_get_design_changes`, and posts the messages that code.js would post. The host sends the selection and the page after each command and at the start of each bridge call on the file, without a compare.
- `figma_get_design_changes`: figma-headless-cli answers it from a change buffer of each file in the daemon (200 entries, as the upstream), not from the upstream buffer. A call without a file uses the file of the session (the last `figma_navigate`); without one it is `USAGE`. When the tab of the file was reloaded or opened again (a new baseline), the next answer has `baselineReset: true` and `baselineResetAt` (one time); the changes before the new baseline are not known. The buffer is lost when the daemon stops.

## Differences from the bridge

Compatibility notes

- `figma_navigate` opens a file (the bridge only switched between files open in Figma Desktop) and pins it (`lock: true` by default).
- Gate tools need `plan` and then the second call with the code. The output of the second call is the core GateDone with the tool result in `result`.
- The core refuses write tools outside the write targets of the user config (test folder, scratch files, released keys).
- MCP App tools return their data (always the raw result, because their views parse it). The MCP server serves the app UI resources of the upstream (`ui://...`) with `resources/list`, `resources/templates/list` and `resources/read` (`src/mcp.ts`, through the daemon operation `figma_cli_resources`). It hides the app tools from clients without MCP Apps support. See `../docs/clients.md`.
- Code Connect publish / unpublish (gate) run only with `dryRun: true` in both calls. Their targets are the files in the Code Connect files of the repo. figma-headless-cli can not prove these files. `figma_preview_code_connect` is a gate too. The confirm of these three tools runs the repo CLI with the owner's token, so it needs `ownerWord` (the owner's words from the chat, journaled). This stops accidents and makes each run traceable. It does not stop a hostile agent with a shell.
- Local output paths (`outDir`, `outputPath`, `outputDir`, and `repoRoot` of `figma_generate_code_connect` with `write: true`) must be absolute paths inside the output roots of the user config (`outputRoots`) or the tool home. `figma_export_tokens` needs `outputPath`, the `figma_ds_*` tools need `outDir`.
- A write or gate call always names its target file to the upstream (`fileKey` or `fileUrl` of the tool schema). Thus the upstream can not pick another active file.
- Two destructive steps of the upstream ask the person first (MCP form elicitation): the delete of dev resources (`figma_manage_dev_resources` with `delete`) and the SVG update of a component that is in use (`figma_import_svg` over a used or published component; `dist/core/asset-tools.js:496`, `dist/core/dev-resource-tools.js:116`). figma-headless-cli declares forms but never answers them, so the upstream returns `input_required` and changes nothing. These steps do not run through figma-headless-cli (no gate for them yet); do them in Figma.
- `figma_watch_console` holds no file lock and calls no upstream tool: the daemon collects the console messages of the file while they pass to the plugin UI, so the `figma_execute` that it watches can run; `duration` is 0-300 seconds; `totalLogsInBuffer` counts the last 1000 messages that the daemon saw for the file.
- The Token Browser tools (`figma_browse_tokens`, `token_browser_refresh`, `token_browser_export`, an MCP App) are not supported (`NOT_SUPPORTED`; the upstream keeps one file for all sessions). Use `figma_get_variables`, the core `variables.*` operations and `figma_export_tokens`.
- If another local client replaces a connection on the upstream port, the bridge tools stop (`INTERNAL`) until the daemon restarts. The upstream port is random in 20000-59990 (`FIGMA_HEADLESS_CLI_COMPAT_PORT` sets it).

## Tests

```sh
npm ci                             # in the package folder (one package.json since figma-headless-cli 0.1.0)
npm run test:compat                # unit tests, pinned list = live list, OpenAPI and reference current, 3 surfaces equal
npm run gen                        # write spec/openapi.*.yaml and ../docs/REFERENCE.md (build output, git ignores them)
npm run upstream:check             # pinned tool list = live tools/list of the installed upstream
```

Live scripts (parity profile, test files only): `scripts/parity-suite.ts`, `scripts/speed.ts`, `scripts/live-call.ts`, `scripts/mcp-call.ts`.

## Licence

figma-console-mcp is MIT (Copyright (c) 2025 Figma Console MCP Contributors). It is a pinned npm dependency, not copied into this repo. `upstream/tools-2.5.1/` holds the tool definitions of the upstream (names, descriptions, schemas): `index.json` (order) and one file per tool in `tools/`. Its licence text: `upstream/LICENSE-figma-console-mcp.txt`. This module uses no code of silships/figma-headless-cli.
