# figma-headless-cli: how to start

This page is for an agent or a script that uses figma-headless-cli for the first time. Language: STE.

figma-headless-cli drives Figma in a headless Google Chrome. It needs no Figma Desktop and no plugin. One local daemon holds the browser. You reach the same operations in three ways, with the same name, the same input and the same output:

| Entry point            | Who uses it                                  | How                                                    |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------ |
| HTTP API of the daemon | scripts, any agent (Codex, Claude, CI tools) | `POST http://127.0.0.1:<port><route>` with a JSON body |
| CLI                    | shells, agents without MCP                   | `bin/figma-headless-cli call <id> --input '<json>'`    |
| MCP server (stdio)     | Claude Code, Codex, other MCP clients        | `bin/figma-headless-cli-mcp`                           |

The contract of all operations: `compat/spec/openapi.full.yaml` (core operations from `spec/main.tsp`, `figma_*` tools with the names and inputs of figma-console-mcp 2.5.1). The full list with inputs: `docs/REFERENCE.md`. Both files are build output (git does not keep them): run `npm run gen` in `compat/` (also `npm test` there) to write them. An MCP client gets the same list from `tools/list`; the daemon builds the contract in memory.

## 1. Install and log in (once per computer)

A Figma REST token is optional (`docs/NO-TOKEN.md`): without it the tool uses the page, and the functions that need REST give `NEEDS_TOKEN`. To use a token, set `FIGMA_ACCESS_TOKEN` in the environment of the shell: `auth status` and every other command start the daemon, and the daemon reads the token and `FIGMA_HEADLESS_CLI_REST_MODE` only at its start. With `blockWorkFiles: true` and no token, a short file URL `/design/<key>/` gives `DENIED_FILE`: the core can not prove that the file is not a branch of a work file. If the daemon already runs without the token, stop it (`bin/figma-headless-cli session stop`) and run the command again. A branch needs the token too while `blockWorkFiles` is on, in each URL form (short, `?branch-id=` or canonical `/design/<main>/branch/<branch>/`): the core proves its main file only through REST, and else gives `DENIED_FILE`. Without a token, only a file of `scratchKeys` in the user config opens while `blockWorkFiles` is on: for any other key the core can not prove that it is not a branch of a work file (`DENIED_FILE`). The user config (README, section "Config") names the work files and the write targets.

```sh
npm install -g figma-headless-cli
figma-headless-cli auth login     # the owner signs in through a visible window
figma-headless-cli auth status    # expect "loggedIn": true
```

In a source checkout, run `npm ci` and use `bin/figma-headless-cli` in place of the installed command. An agent never logs in. If `loggedIn` is false, stop and ask the owner.

## 2. Start the daemon and find the token

Every command starts the daemon on demand. To start it in the foreground: `bin/figma-headless-cli serve`.

The daemon file is `<tool home>/daemon.json` (mode 0600; tool home = the state root `home` of the user config, default `~/.figma-headless-cli`). It holds `port` and `token`. The token is a secret: do not print it into logs or reports. With `FIGMA_HEADLESS_CLI_HOME=<folder inside the state root>` the daemon file is `<FIGMA_HEADLESS_CLI_HOME>/daemon.json`.

```sh
D=~/.figma-headless-cli/daemon.json   # or <home of your config>/daemon.json
PORT=$(jq .port "$D"); TOKEN=$(jq -r .token "$D")
```

Request headers:

- `Authorization: Bearer <token>`: always.
- `X-Figma-Headless-Cli-Caller: <your name>`: the journal of write and gate calls keeps it.
- `X-Figma-Headless-Cli-Wait: no`: if the file is busy, get `BUSY` (HTTP 409) at once. Without it, your call waits in the queue of the file.

Read operations answer in the compact form by default (`meta.format: "compact"`, `data`, `dict`: `docs/COMPACT.md`). Give `"raw": true` in the body for the raw form.

Answers: `{"ok": true, "command": "<id>", "data": {...}, "meta": {...}}` or `{"ok": false, "command": "<id>", "error": {"code": "...", "message": "...", "details": {...}}}`. The error codes are the `ErrorCode` enum of the contract.

## 3. Three examples with curl

```sh
# The token goes on stdin (curl -H @-; printf is a shell builtin): process arguments are visible to other local users.
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
H=(-H @- -H "X-Figma-Headless-Cli-Caller: my-agent" -H "content-type: application/json")
URL="https://www.figma.com/design/<file key>/"

# 1. Open a file for the figma_* tools (it opens headless and pins the file)
auth | curl -s -X POST "http://127.0.0.1:$PORT/tools/figma_navigate" "${H[@]}" -d "{\"url\":\"$URL\"}"

# 2. Read the variables (figma_* tool, read class)
auth | curl -s -X POST "http://127.0.0.1:$PORT/tools/figma_get_variables" "${H[@]}" -d '{"format":"summary"}'

# 3. Read the collections (core operation, read class)
auth | curl -s -X POST "http://127.0.0.1:$PORT/variables/collections" "${H[@]}" -d "{\"url\":\"$URL\"}"
```

## 4. The same three with the CLI

```sh
export FIGMA_HEADLESS_CLI_CALLER=my-agent
bin/figma-headless-cli call figma_navigate --input "{\"url\":\"$URL\"}"
bin/figma-headless-cli call figma_get_variables --input '{"format":"summary"}'
bin/figma-headless-cli call variables.collections --input "{\"url\":\"$URL\"}"    # or: bin/figma-headless-cli variables collections "$URL"
```

`--input @file.json` reads the input from a file. The CLI prints the same envelope as the HTTP API. Exit 0 = ok, 1 = typed error, 2 = usage error.

## 5. MCP server

Run `bin/figma-headless-cli-mcp` (Node >= 26). It is a client of the daemon. It lists every daemon operation from the contract. `figma_*` tools keep their names (`figma_get_variables`). Core operations use the id with `_` (`variables_list` = `variables.list`): MCP clients accept only `[a-zA-Z0-9_-]` in a tool name. As figma-console-mcp, it starts with the core bridge tools. `figma_enable_toolsets` adds toolsets. `FIGMA_TOOLSETS=all` lists all.

Claude Code (`.mcp.json` of a project, or `claude mcp add`). Replace `<package>` with the absolute path of the package folder (or use the command `figma-headless-cli-mcp` of a global install):

```json
{
  "mcpServers": {
    "figma-headless-cli": {
      "type": "stdio",
      "command": "node",
      "args": ["<package>/bin/figma-headless-cli-mcp"],
      "env": { "FIGMA_HEADLESS_CLI_CALLER": "claude-code" }
    }
  }
}
```

The MCP server adds its process id to the caller name (`claude-code@1234`): two sessions with the same name keep their own file of `figma_navigate`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.figma-headless-cli]
command = "node"
args = ["<package>/bin/figma-headless-cli-mcp"]
env = { FIGMA_HEADLESS_CLI_CALLER = "codex" }
```

For the entry with the name `figma-console`, see section 6.

## 6. The MCP entry of an agent

Use one MCP entry with the name `figma-console`. With this name the tool names of the agent are `mcp__figma-console__figma_get_variables` and so on. These are the names in older skills and prompts, so they keep working. figma-headless-cli is the only Figma tool: there is no Desktop Bridge and no Figma plugin behind these names. Difference to the bridge: writes run only on the write targets of the user config, and work files need `--work-file` (section 7).

Claude Code (`~/.claude.json` `mcpServers`, user scope, or `.mcp.json` of a project). Replace `<package>` with the absolute path of the package folder. If an older `figma-console` entry with `npx figma-console-mcp` exists, replace it with this entry:

```json
"figma-console": {
  "type": "stdio",
  "command": "node",
  "args": ["<package>/bin/figma-headless-cli-mcp"],
  "env": { "FIGMA_HEADLESS_CLI_CALLER": "claude-code" }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.figma-console]
command = "node"
args = ["<package>/bin/figma-headless-cli-mcp"]
env = { FIGMA_HEADLESS_CLI_CALLER = "codex" }
```

Then:

1. Start a new session. The MCP server starts the figma-headless-cli daemon on demand.
2. Call `figma_navigate { url }` before other tools: figma-headless-cli opens the file itself.
3. The core operations of figma-headless-cli come in the same server with `_` in the name (`mcp__figma-console__variables_list`).

Test (2026-12-03): a new Claude Code 2.1.332 session with only this entry (`claude -p --strict-mcp-config --mcp-config <file with the entry>`) called `mcp__figma-console__figma_get_status` through figma-headless-cli: `mode: local`.

## 6a. Compact read (`figma_cli_read`)

Use `figma_cli_read` to read a node tree with few tokens. Inputs: `nodeId` (default: the current page), `depth` (default 3), `detail`, `format` (`json` or `outline`), `dedupe` (default true), `includeHidden` (default false).

- `minimal`: id, type, name, size.
- `compact` (default): plus auto layout, fills and strokes, radius, opacity, text and font, component and its properties, bound variables. Instances are a stub (component and properties).
- `full`: plus position, effects, constraints, description, and the children of instances.
- `inspect`: the Inspect projection of figdiff (CSS-like values, no ids). Use it for a review, not for a write.

Rules of the output: the read leaves out invisible layers and default values. Numbers have no float noise. A text layer shows its text, not a name that repeats the text. Variables and styles appear by name. One dictionary at the end maps each name to its id: give that id to a write tool. A sibling with the same structure as an earlier sibling is one line `#id = #first texts=[...]`.

Prior art, read before the design: figma-mcp-go 0.1.3 `get_design_context` (detail minimal, compact, full, and `dedupe_components`). Framelink figma-developer-mcp 0.13.2 (no invisible nodes, one style dictionary). The verbosity and depth options of figma-console-mcp. figdiff (Inspect projection).

Size of the output on the test file. The tokens are an estimate: bytes / 4.

| Node               | Read                                     | Bytes  | Tokens (est.) | Share |
| ------------------ | ---------------------------------------- | ------ | ------------- | ----- |
| Section, 22 layers | `figma_get_file_for_plugin` depth 5      | 4836   | 1209          | 100 % |
| Section, 22 layers | `figma_get_file_data` full depth 3       | 22207  | 5552          | 459 % |
| Section, 22 layers | `figma_cli_read` compact json depth 5    | 2287   | 572           | 47 %  |
| Section, 22 layers | `figma_cli_read` compact outline depth 5 | 1469   | 367           | 30 %  |
| Section, 22 layers | `figma_cli_read` minimal outline depth 5 | 854    | 214           | 18 %  |
| Frame, 322 layers  | `figma_get_file_for_plugin` depth 5      | 47551  | 11888         | 100 % |
| Frame, 322 layers  | `figma_get_file_data` full depth 3       | 176441 | 44110         | 371 % |
| Frame, 322 layers  | `figma_get_file_data` summary depth 3    | 11036  | 2759          | 23 %  |
| Frame, 322 layers  | `figma_cli_read` compact json depth 5    | 23445  | 5861          | 49 %  |
| Frame, 322 layers  | `figma_cli_read` compact outline depth 5 | 16045  | 4011          | 34 %  |
| Frame, 322 layers  | `figma_cli_read` compact outline depth 3 | 7157   | 1789          | 15 %  |
| Frame, 322 layers  | `figma_cli_read` inspect (whole subtree) | 113920 | 28480         | 240 % |

`figma_get_file_data` summary gives names and types only (no fills, layout or text). On the first run its call on the large frame did not answer within 15 minutes. On the second run it answered in 1.4 s.

A write from compact data: the compact outline of the 322-layer frame shows the line `FRAME "Button — Submit" #67:174 ... fill=var(color/primary)`. With the id 67:174 from that line, `figma_set_fills` and `figma_rename_node` changed the button. A new compact read shows `fill=#e5484d` and the new name.

## 6b. Diff (`figma_cli_diff`, `figma_cli_changelog`) and snapshots

figdiff runs in figma-headless-cli. Both tools are read class and take the same inputs:

- `before` (required): a Figma design URL of the live file or a branch (`/design/<main>/branch/<branch>/...`), or a snapshot id (`snap-...`).
- `after`: the same forms. Default: the live file of `before` (of the snapshot file when `before` is a snapshot).
- `nodeId`: compare only this node and its descendants (a page id works too; the document root `0:0` means the whole document, and with a snapshot side the scope of the snapshot, as without `nodeId`). The sides read all pages and the result is limited to the node, so a move of the node (also to another page) and its new place among its siblings show as changes. Default: all pages, or the scope of a snapshot side.

`figma_cli_diff` gives the git-style Inspect diff (`- old` / `+ new` property lines). `figma_cli_changelog` gives a short list. `structuredContent.changes` is true when layers were added, removed or changed, or a value is unknown (the exit code 3 of figdiff). figma-headless-cli reads the live side in the page (`exportAsync` JSON_REST_V1): no REST token, no `.fig` file.

Old states are snapshots. A `?version-id=` URL gives `NOT_IMPLEMENTED`: the Plugin API in a version page shows the live document (gate run 2026-12-04). Take the "before" of a change as a snapshot:

- `figma-headless-cli snapshot save <url> [--ids <page or node ids>]` (`snapshot.save`, read class; a branch needs its canonical URL `/design/<main>/branch/<branch>/`, else `USAGE`): exports the pages that hold the ids (default: the current page) and keeps them in `<tool home>/snapshots/<snapshotId>.json`. The answer gives `snapshotId`, `fileKey`, `url`, `scope` (`ids`, `pageIds`, `nodeIds`) and `versionId` (null). A `?version-id=` URL gives `NOT_IMPLEMENTED`.
- `figma-headless-cli version save <url> --title <t> --snapshot page|<ids> ...` (`version.save` with `snapshot`): saves the version, then the snapshot of that scope in the same tab turn (if the document digest changed between them, `BUSY` and no snapshot; the version stays; what the digest covers: "Limits" below); `snapshot.versionId` is the new version. If the snapshot fails after the version, the error names the saved version (`details.versionId`), and that version has no snapshot. `snapshot.save` reads the current state, not the state of that version: it is only a new start point for later comparisons. For a version together with its snapshot, correct the cause of an error that is not `BUSY`, then run `version save --snapshot` again with a new, unique `--title` (a new version and its snapshot; `version.restore` refuses a title that names two versions).
- With a snapshot side, the diff is limited to the scope ids of the snapshot (`scope.ids`: the page or node ids as given; `nodeId` overrides). The live side reads all pages, so a node that moved out of the scope pages shows as a change. Two snapshots must hold the same pages; between two snapshots a node that moved to a page outside the scope shows as removed.
- A snapshot also keeps the order of all pages of the file (`doc.pageOrder`: id and name). A move of a snapshot page in the page list shows as `child order` of the document: without `nodeId` (also for a snapshot of node ids) and with `nodeId` of that page. A new page or a removed page outside the scope is not a move. A snapshot saved before this field has no page order: it stays readable, and it shows a change of order only among the pages that it holds.
- Effects rules of the diff: (1) a hidden effect draws nothing, so an edit of a hidden effect gives no record (as for hidden shadows and uniform blurs); showing or hiding an effect is one record (of its CSS property when it has one). The order of noise, texture and glass among the visible layer blurs is compared only when both sides have the same number of visible layer blurs: if the number of visible layer blurs changes, a change of that order gives no separate record. A token bound to an effect is named by the place of the effect among the visible effects of its CSS property, so a move of a hidden effect is not a token change. (2) Figma Inspect prints the same `box-shadow` whether a shadow is shown behind the transparent areas of the layer (`showShadowBehindNode`) or not. When a visible drop shadow on either side has this flag, any change of the ordered list of the visible shadows (drop and inner shadows: CSS fields and flags) is one `? box-shadow` record for review (`? filter` for a group), also when the CSS change alone is known.
- A layer path in the text shows the place of an ancestor among its siblings with the same name as `"Screen/Card"[1 of 2]"/Label"`: the place is outside the quotes, so a layer named `Card [1 of 2]` gives a different text.

Limits:

- A read is not atomic: figma-headless-cli exports the pages one after the other, and Plugin API change events do not fire in the page (`src/editgate.ts`). This is true for a live read and for `snapshot save`. Also a snapshot of one page reads the page order after the page content, so an edit in that time can give the old content with the new page order. An edit by another person during the read can show as a removed layer, or keep a moved layer twice (a later diff can then fail with `E_PARSE`). Take snapshots and live reads while nobody edits the file.
- A branch source must open as `/design/<main>/branch/<branch>/`. If the page shows only the short form `/design/<branch>/`, the main file is not proven and the call gives `USAGE` (no REST to read the main file).
- The live side of a diff exports all pages (128 MB limit), also when the other side is a small snapshot: a very large file can fail with the size limit.
- `figma_cli_read` with `detail: "inspect"` exports the whole page of the node (128 MB limit), so a small node on a very large page can fail with the size limit.
- `version save --snapshot` stores the snapshot only when the document digest after the snapshot read equals the digest before the version. The digest is `EXPORT_DIGEST` (`src/gate-check.ts` `exportDigest`, called by `src/version-vars.ts` `documentDigest`): the JSON_REST_V1 export of every page, the local styles, and the local variable collections and variables, but not the override values of extended variable collections (the formula is journaled and stays). It does not cover document settings, for example the color profile (`documentColorProfile`), which changes the CSS colors of a diff: a change of such a setting gives no `BUSY`. An edit that is made and undone between the two reads (A-B-A) is not seen either: the page gives no immutable revision.
- The text of a diff never shows node ids. A path names an ancestor by its name and, if it has same-name siblings, by its place among them (on the after side, by its place in the before snapshot). So two different frames can still get the same path text, for example: a frame `Draft` is renamed to `Slot` next to a frame `Slot`, and a layer moves between them; or same-name frames are reordered across two containers. `nodeId` does not settle this: it filters both sides, so the result holds the layers that are in that node on the before side or on the after side, and its text can be the same. To see which frame holds a layer, look at the layer tree of each source (for example in Figma, or the layer parents in the snapshot file).

## 7. Classes: what you may do

- **read**: no change in Figma. Works on files that the core lets the browser open. With `blockWorkFiles: true` in the config, the core blocks all access to the work files: `figma_navigate` and reads of them give `DENIED_FILE`. A short URL `/design/<key>/` can name a branch of a work file: without `FIGMA_ACCESS_TOKEN` in the environment of the daemon, the core can not prove its main file and refuses it (`DENIED_FILE`). Set the token before the daemon starts: with `blockWorkFiles: true` a branch needs the token in each URL form, also the canonical URL `/design/<main>/branch/<branch>/` (the core proves its main file only through REST).
- **write**: changes a file. Only in the test folder, the scratch files and the released keys of the user config. Work files need `--work-file` (core) and else give `DENIED_FILE`. Before the first write to a file, the daemon saves a version. Each write is a journal line.
  - Core write operations need `write: true`, `expectFileKey` and `label`.
  - `figma_*` write tools need no new input: the target is the tool's own `fileKey` / `fileKeys` / `fileUrl`, else the file of the last `figma_navigate` of the same caller (`X-Figma-Headless-Cli-Caller`; each MCP server process has its own caller name). The daemon compares that key with the open file. With several agents on one daemon, give each its own caller name, or name the file in each write.
- **gate**: merge, publish, accept library updates, restore, and the tools `figma_post_comment`, `figma_delete_comment`, `figma_preview_code_connect`, `figma_publish_code_connect`, `figma_unpublish_code_connect`. Two calls: first `plan: true` (nothing changes, you get a plan and a one-time code), then `confirm: "<code>"`. A comment is a message to people: get the yes of the owner before each confirm, and give the owner's words as `ownerWord` (the daemon refuses the confirm without them). The Code Connect tools run the CLI of the repo with the token of the owner: get the yes of the owner before each confirm. Publish and unpublish run only as a dry run (`dryRun: true` in both calls). A Code Connect confirm also needs `ownerWord`: the words of the owner from the chat that allow it. The journal keeps them. Limit: this stops accidents and makes each run traceable. It does not stop a hostile agent that has a shell as the same user. Send each gate plan to the owner and use only a code that the owner approves, also in the test project and the scratch file.

The daemon enforces the classes. A client can not skip them.

Local files: the output paths of local tools (`outDir`, `outputPath`, `outputDir`) must be absolute paths inside the output roots of the config (`outputRoots`) or the tool home. `figma_export_tokens` needs `outputPath` and `format`, and takes no `configPath`. The `figma_ds_*` tools need `outDir`. An existing output file, or a folder that is not empty, needs `overwrite: true`.

### Destructive - owner approval

These operations need the approval of the owner for each case, also in test files. They are gate class. Confirm them with the plan code and `ownerWord`: the words of the owner from the chat. The journal keeps these words.

The operations:

- `figma_delete_variable_collection` (a collection and all its variables),
- `figma_delete_comment`,
- `figma_unpublish_code_connect`,
- core operations: `library.publish` (a removal of published assets can not be excluded), `library.unpublish`, `branch.merge` and the other core gates (rules of the core).

figma-headless-cli has no operation that deletes a file or a branch. Deletes of single layers, variables and properties inside a task are normal writes. They get one version before the batch and need no owner approval.

## 8. Several agents

Calls for one file run one after the other. Calls for different files run at the same time. A call that waits gets `meta.queuedMs`. With `X-Figma-Headless-Cli-Wait: no` a busy file gives `BUSY`.

## 9. Stop

`bin/figma-headless-cli session stop`. The daemon also stops after 15 minutes without calls.
