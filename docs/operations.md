# Change and compare files

## Choose the operation class

Run `figma-headless-cli help` to see the class of each operation. The table describes the core operations. Bridge writes use the target and label rules below.

| Class     | Meaning                                                              | What you must give                                                        |
| --------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `read`    | No change to the Figma file                                          | See the operation inputs                                                  |
| `write`   | A change to a file                                                   | `--write`, `--expect-file-key` and `--label`, and a permitted target file |
| `gate`    | An action that other people see, or that is difficult to reverse     | Two calls: `--plan`, then `--confirm` with the code from the plan         |
| `session` | Control of the daemon                                                | See the operation inputs                                                  |
| `by-flag` | `plugin.eval` and `bindings.clean`: a read or a write, as you select | The items of the class that you select                                    |

### Read

- A raw read script gets a read-only wrapper around the `figma` object. A property set or a call of a write method fails with `WRITE_REJECTED`.
- During a `plugin eval` call in the read class, the tool holds the change messages that the page sends to Figma. If the script makes an edit, the tool does not send it, closes the tab, and answers `READ_VIOLATION`.
- If a script sends an edit around this guard, the answer is `READ_VIOLATION` with `undone: false` in the details. The tool does not undo the edit. Examine the file, and restore a version if necessary.

### Write

For a core write to an existing file, the daemon applies the following rules.

1. The call must have `--write`, a `--label` of 3 or more UTF-16 code units, and `--expect-file-key`. The key must be the key of the open file. For a branch, it is the branch key.
2. The file must be a permitted target. The permitted targets are a scratch file of the config, a released key of the config, and a file in your test folder. The tool must prove that the file is in the test folder. Other files give `DENIED_FILE`. The tool permits a work file only with `--work-file` (see [Protected files](#protected-files)).
3. The tool writes an intent line to the journal. If it cannot write the journal, the write does not run.
4. The tool saves a named version before the first write of a batch. A batch is a sequence of writes to one file with the same label. The title is `Before write: <label> #<tag><versionSuffix>`; the tag is 6 random hexadecimal characters, so two batches with the same label get different titles. The journal line of this version save has the exact title (`versionTitle`) and the version id. If the version save fails, the answer is `VERSION_FAILED` and the write does not run. Without a REST token, the tool reads the document digest before and after the save, because a restore without a token can verify the version only against it. If a digest read fails, or the digests are different (another person edited the file during the save), the answer is also `VERSION_FAILED` and the write does not run; when the version was already saved, its id is in `details.versionId`. Run the write again: it saves a new version. The same rule applies to the version before a gate confirm (make a new plan first). On a large file whose digest read times out, use a REST token ([NO-TOKEN.md](NO-TOKEN.md)).
5. The write runs. Then the tool writes a result line to the journal.

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli variables set-values "$URL" --items ./items.json \
  --write --expect-file-key FILE_KEY --label "spacing update"
```

The file `items.json` holds a list of 20,000 items at most. Each item names a variable, a mode, and a value or an alias:

```json
[
  { "variable": "spacing/md", "mode": "Default", "value": 16 },
  { "variable": "color/primary", "collection": "Colors", "mode": "Light", "value": "#1463FF" },
  { "variable": "color/accent", "mode": "Light", "alias": "color/primary" }
]
```

These rules also apply:

- Without a config file, the tool has no write target, so it refuses each write.
- `plugin eval` is a write only with `--class write` and the three write options. Without `--class`, it is a read.
- `bindings clean` without `--write` is a dry run. It gives a plan and the hash of the plan. The write needs `--plan-hash` with that hash, and `--page-name` or `--root` (not both). A page name must name one page; else give the page id with `--root`.
- `file create` has no open file. It needs `--write`, `--label`, and a name that the config permits.
- A bridge write tool needs no more input. Its target is the tool's own `fileKey`, `fileKeys` or `fileUrl`. Without them, the target is the file of the last `figma_navigate` call of the same caller. The label of a bridge write is the text `bridge writes by` and the caller name. Thus each caller has its own batch.
- The tool `figma_execute_across_files` with `allFiles: true` targets each file that is open in the daemon for the bridge tools, not only your last file. Each target must be a permitted write target. To limit the write, give `fileKeys`.
- A write script cannot call `remove()` on a page, a variable collection, a variable, a style, a component, or a node that holds components. The answer is `SCRIPT_ERROR` with a message that starts with `DESTRUCTIVE_REJECTED`. The bridge tool `figma_delete_variable` is different: it removes one variable as a normal write.
- An error with `mayHaveApplied: true` in the details means that a part of the change can be in the file. The error `DAEMON_UNAVAILABLE` after a write call means the same. Read the file and the journal before you try again.

### Gate

The tool has 11 gates. The core gates are `library.publish`, `library.unpublish`, `library.acceptUpdates`, `branch.merge` and `version.restore`. The bridge gates are `figma_post_comment`, `figma_delete_comment`, `figma_delete_variable_collection`, `figma_preview_code_connect`, `figma_publish_code_connect` and `figma_unpublish_code_connect`. The Slides gate `figma_delete_slide` gives `NOT_SUPPORTED`: FigJam and Slides are not supported.

Do a gate in this sequence:

1. Run the command with `--plan`. Nothing changes in the file. The answer has the plan, a screenshot and a one-time code (`confirmCode`). The code is good for 15 minutes, for one file, one action and the same parameters.
2. Show the plan to the owner of the file. Wait for the approval of the owner.
3. Run the command with `--confirm` and the code. The tool saves a version (title `Before <gate>: <label> #<tag><versionSuffix>`), then it does the action. The answer shows the result in `done`, and its notes give the id and the title of that version.

> **Caution:** The tool does not ask the owner. For a gate that needs no owner word, the code is sufficient for the confirm step. Do not run the confirm step before the owner approves the plan.

For a core gate, the plan step reads the facts from the file and stops before the confirm control. The confirm step reads the facts again. If they are different, the answer is `CONFIRM_INVALID` and the action does not run. After the action, the tool examines the file. The answer has `done: true` only when the tool proved the result. The field `verify` shows what the tool compared. For `version.restore`, the tool compares the document. It compares the variable values only when the journal has a variable digest for that version. The tool writes this digest when it saves a version and can read the variables. Without the digest, `verify.variables` is `not compared`, also with `done: true`. The journal also keeps a digest of the variables with their ids (versions that this release saves): a variable that was deleted and made again with the same name and value is then a difference (the plan binds it, and `verify.variableIds` shows the result). The override values of an extended variable collection are in this ids digest, in the plan facts and in the publish facts; the journaled variable and document digests of earlier versions keep their formula. When the ids digest changed during the save or could not be read, the journal line says so: the restore then does not compare the ids, and the plan never reports the file as already equal to that version.

Limits of the core gate checks (the facts are read one after the other, not as one snapshot):

- `branch.merge` reads the branch, then the main file, just before the click; each read can take minutes. An edit of the branch during the read of the main file is not seen before the click. The result check after the click then gives `done: false` (the main file does not reach the planned branch content).
- `version.restore` checks the file again just before the menu item `Restore this version`, with separate reads, not one snapshot. An edit made during these reads or after them, before the click, can be missed, and the restore can overwrite it. The backup version is saved before these reads, so it does not hold such an edit. Do not edit the file while a restore runs.
- `library.acceptUpdates`: library variables have no REST publish time (the Variables REST API needs an Enterprise plan). A newer publish of a library variable between the plan and the click is not seen. The plan lists such an update in `unverified`, and the result has `done: false` with `verify.status` `unverified`.

For a bridge gate, the plan shows only the tool and its arguments. The confirm step saves a version, then runs the tool with the same arguments. It does not compare the file with the plan, so it does not see a change that a different person made after the plan. For a bridge gate, `done: true` means only that the tool reported no error. The plan shows up to 500 UTF-16 code units of each JSON argument value. Thus show the owner the full arguments, for example the full text of a comment.

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli library publish "$URL" --plan \
  --expect-file-key FILE_KEY --label "publish tokens"
# Show the plan to the owner. Continue only after the owner approves it.
IFS= read -r OWNER_APPROVAL < ./approval.txt || exit 1
figma-headless-cli library publish "$URL" --confirm CODE \
  --expect-file-key FILE_KEY --label "publish tokens" \
  --owner-word="$OWNER_APPROVAL"
```

The example gives the owner's words because a publish needs them (see the list below). The file approval.txt holds the owner's approval of this plan, as in the branch merge example.

Some confirm steps also need the words of the owner, in `--owner-word` on the CLI or in `ownerWord` on the HTTP API and in MCP:

- The destructive core gates: `branch.merge` (Figma archives the branch after the merge) and `library.unpublish`
- `library.publish`, with or without a REST token: a removal of published assets can not be excluded (without a token deleted assets are only in the dialog; REST has no published variables). Exception: the setting `unattendedPublish` (see below)
- Each bridge gate
- Each gate on a work file

For a branch merge, ask the owner to approve the specific plan. Save their single-line response as plain text in `approval.txt`. End the line with a newline. Replace the sample URL, branch key, and confirmation code before running this example.

```sh
(
  BRANCH_URL="https://www.figma.com/design/FILE_KEY/branch/BRANCH_KEY/"
  IFS= read -r OWNER_APPROVAL < ./approval.txt || exit 1
  figma-headless-cli branch merge "$BRANCH_URL" --confirm CODE \
    --expect-file-key BRANCH_KEY --label "merge spacing" \
    --owner-word="$OWNER_APPROVAL"
)
```

The daemon trims surrounding whitespace and records up to 300 UTF-16 code units of the approval in the journal. Ask the owner for a shorter response if any approval condition falls outside that limit. The tool refuses a text with a clear refusal, for example "no", "not yet" or "wait". If the words are missing, the confirm does not run and the code stays good. The tools `figma_publish_code_connect` and `figma_unpublish_code_connect` run only with `dryRun: true`.

Publish without a person (for CI): turn on the config field `unattendedPublish` or set `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH=1` ([Configuration](configuration.md#config-file)). It is off by default. Turn it on only when you accept each publish that the plan shows, also the removal of published assets. When it is on, a `library.publish` confirm with the plan code needs no `--owner-word`. When `--owner-word` is given (any value, also `N`, empty or `null`), the tool checks it: a clear refusal (for example "wait" or "no") or a text shorter than 2 characters or a value that is not text refuses the confirm and the code stays good. The plan, the bind checks, the version before the click and the check after the click stay. The plan notes say when the publish removes published assets and that the setting is on. The journal lines of the confirm have `unattendedPublish: true` and `unattendedPublishSource` (`config` or `env`). A value of `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH` applies to the daemon that starts with it until that daemon stops: to change the mode through the environment, run `figma-headless-cli session stop` first. The other gates do not change: `library.unpublish`, `branch.merge` and each bridge gate still need the owner's words, and so does each gate on a work file, also `library.publish`.

### Protected files

The config field `workFiles` names the files that you want to protect. Their branches are also protected. These rules apply to a work file:

- The tool reads it as each other file.
- A core write or a gate needs `--work-file` on the CLI, or `workFile: true` on the HTTP API and in MCP. Without it, the answer is `DENIED_FILE`. On each other file, `--work-file` gives `USAGE`.
- Each confirm step of a core gate needs the owner word.
- The bridge write tools and the bridge gates do not run on a work file.
- With `blockWorkFiles: true`, the tool refuses each access to the work files, also a read.

### Journal

The journal records the intent and result of guarded operations. The default journal folder is `~/.figma-headless-cli/journal/`. The journal has one JSON Lines file for each day. A line has the time, the file key, the command, the label, the caller, and the path and hash of the config. A line can also have a version id and the hash of a script. The folder `scripts` in the journal folder keeps each write script under its SHA-256 hash.

### Limits of the safety model

- The tool trusts you and the agents that run as your user on this computer. The model stops accidents and mistakes of agents. It does not stop a person or a program with your user account.
- The config file decides the policy. A program that can change the config file, or set `FIGMA_HEADLESS_CLI_CONFIG`, can remove a work file from the list. The journal records the config path and hash on each line, so you can see such a change afterwards.
- The owner word is a record. It is not an authentication.
- The wrappers around the `figma` object are not a sandbox. A script can get the raw Plugin API in ways that the wrappers do not see.
- With a REST token, the proof of the test folder compares only the folder name. A folder with the same name in a different team also passes. Give your test folder a name that no other folder has.
- A positive proof of the test folder stays in memory for 10 minutes. The tool does not see a move of the file in that time.
- Use the saved version to recover file contents. A version cannot reverse every external action, such as posting a comment.

## Compact output

Every read command answers in a compact form by default: the JSON text of an MCP block becomes JSON, default values and the `_mcp` tag go, and repeated values are in one `dict` (`"§1"`, `"§2"`). The envelope has `meta.format` `compact`. Add `--raw` (CLI) or `"raw": true` (HTTP, MCP) for the raw answer. The rules and the measured sizes: [compact output rules](COMPACT.md).

The tool `figma_cli_read` reads a node tree with a small output. Use it when an AI agent must read a design with few tokens.

```sh
figma-headless-cli call figma_navigate \
  --input '{"url":"https://www.figma.com/design/FILE_KEY/"}'
figma-headless-cli call figma_cli_read \
  --input '{"nodeId":"1:2","depth":5,"format":"outline"}'
```

The input `detail` selects the level:

- `minimal`: id, type, name and size
- `compact` (the default): also layout, fills and strokes, radius, opacity, text, the component and its properties, and bound variables
- `full`: also position, effects, constraints and the children of instances
- `inspect`: CSS-like values without ids, for a review

For `minimal`, `compact`, and `full`, the reader applies these rules:

- By default, the compact reader skips invisible nodes and omits common default properties.
- When the reader resolves a variable or style, it shows the name and stores its ID in the dictionary. Otherwise it keeps the ID.
- With `"format": "outline"`, each node is one line of text.
- For sibling subtrees with the same structure, the reader can return a reference to the first subtree. The input `"dedupe": false` stops this.

The other inputs are `depth` (default 3), `includeHidden`, `maxNodes` (default 2,000) and `maxText` (default 200). Without `url` or `fileKey`, the tool reads the file of the last `figma_navigate` call.

## Diff and snapshots

The tool `figma_cli_diff` compares two states of a file and prints the layers that someone added, removed or changed. It shows each changed property as a `- old` line and a `+ new` line. The tool `figma_cli_changelog` prints a short list. Both tools are reads. They use the normal access rules for live files.

Both tools have these inputs:

- `before` (necessary): the URL of a file, the URL of a branch (`/design/FILE_KEY/branch/BRANCH_KEY/`), or a snapshot id
- `after`: the same forms (the default is the live file of `before`)
- `nodeId`: compares only this node and the nodes in it (with a snapshot, this input replaces the scope of the snapshot)

A snapshot is a copy of pages that the tool keeps in the folder `snapshots` of the tool home. Save a snapshot of one page before a change, then compare:

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli snapshot save "$URL"
figma-headless-cli call figma_cli_diff --input '{"before":"SNAPSHOT_ID"}'
figma-headless-cli call figma_cli_changelog \
  --input '{"before":"SNAPSHOT_ID","nodeId":"1:2"}'
```

Replace the following:

- `SNAPSHOT_ID`: the value of `snapshotId` in the answer of `snapshot save`

A diff with a snapshot shows only the changes in the scope of the snapshot. Without `--ids`, `snapshot save` reads the current page. Thus the example does not show a change on a different page. With a snapshot, give a `nodeId` only for a node on a page of the snapshot. A `nodeId` that only the other side has, on a page outside the snapshot, gives `USAGE`. With `--ids`, the scope is these page ids or node ids, and the snapshot holds their pages. To compare more pages, get the page ids, then give them to `snapshot save`:

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli file pages "$URL"
figma-headless-cli snapshot save "$URL" --ids 0:1,5:2
```

The command `version save` can also save a snapshot immediately after the version. It saves the title as given: give a new `--title` for each run, because `version restore` refuses a title that names two versions.

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli version save "$URL" \
  --title "Before the spacing update" --snapshot page \
  --write --expect-file-key FILE_KEY --label "spacing update"
```

These limits apply:

- A read is not atomic: a read of the live file and `snapshot save` both export the pages one after the other. An edit by a different person during the read can show as a change, or be missed. A snapshot of one page also reads the page order after the page content, so it can hold the old content and the new page order. Save snapshots and compare when nobody edits the file.
- `version save --snapshot` gives `BUSY` and saves no snapshot when the document digest changed between the version and the snapshot read. The digest covers the pages, the local styles and the local variables, but not the override values of extended variable collections (the digest keeps its journaled formula). It does not cover document settings such as the color profile, and an edit that is undone between the two reads is not seen.
- A snapshot keeps the order of all pages, so a move of a snapshot page shows as `child order` of the document (without `nodeId`, or with the id of that page). The `nodeId` `0:0` (the document) means the scope of the snapshot.
- Two snapshots must hold the same set of pages.
- A live comparison reads all pages of the file, also with `nodeId` (the node filter limits the result after the read). A very large file can go over the size limit of 134,217,728 UTF-16 code units.
- Effects rules of the diff: (1) a hidden effect draws nothing, so an edit of a hidden effect gives no record (as for hidden shadows and uniform blurs); showing or hiding an effect is one record (of its CSS property when it has one). The order of noise, texture and glass among the visible layer blurs is compared only when both sides have the same number of visible layer blurs: if the number of visible layer blurs changes, a change of that order gives no separate record. A token bound to an effect is named by the place of the effect among the visible effects of its CSS property, so a move of a hidden effect is not a token change. (2) Figma Inspect prints the same `box-shadow` whether a shadow is shown behind the transparent areas of the layer (`showShadowBehindNode`) or not. When a visible drop shadow on either side has this flag, any change of the ordered list of the visible shadows (drop and inner shadows: CSS fields and flags) is one `? box-shadow` record for review (`? filter` for a group), also when the CSS change alone is known.
- The text of a diff never shows node ids. A path names an ancestor by its name, and by its place among siblings with the same name. So two different frames can get the same path text. For example: a frame `Draft` is renamed to `Slot` next to a frame `Slot`, and a layer moves from one to the other; the diff shows `"Slot/Button"` on both sides. A `nodeId` filter does not settle this, because it keeps the layers that are in the node on either side. To see which frame holds the layer, look at the layer tree of each source (in Figma, or the layer parents in the snapshot file).
- If the snapshot fails after `version save` saved the version (for example `BUSY`, because the file changed after the version), the error has the version id in its details. That version has no snapshot. `snapshot save` reads the current state, not the state of the saved version: use it only as a new start point for later comparisons. For a version together with its snapshot, first correct the cause of an error that is not `BUSY` (for example a wrong id in `--snapshot`). Then run `version save --snapshot` again with a new, unique `--title`. It saves a new version and its snapshot. The same title would give two versions with that title, and `version restore` refuses a title that names more than one version.

## Known limitations

Reads, snapshots and versions:

- A read is not atomic. A live read and `snapshot save` export the pages one after the other, so an edit by another person during the read can show as a change or be missed. Read and compare while nobody edits the file.
- A diff with a snapshot shows only the pages of the snapshot. Give `--ids` to `snapshot save` for each page that you want to compare.
- A Figma version URL (`?version-id=`) shows the live document to the Plugin API, so a core read (`snapshot save`, `nodes get`, `figma_cli_read`) cannot read an old version. With a REST token, the bridge tool `figma_get_file_at_version` reads an old version through REST. Without a token, save a snapshot before a change to keep the "before" state.
- Without a REST token, some functions are not available (`NEEDS_TOKEN`) and some gate results are `unverified`. The full list: [no-token mode](NO-TOKEN.md).

Writes and gates:

- `version restore` without a token, of a version that an earlier build saved (digest format 2), can give `done: false` (`unverified`) after an exact restore when the file has collections, variables or styles with the same name: then the old and the new digest formulas can give different digests. Check the file by eye, or use a REST token.
- `library publish --confirm` waits after the click until Figma ends the publish: first the dialog shows "Assembling components, styles, and variables", then a toast counts the assets ("Publishing library <n> / <m>"). On a large library this takes many minutes. The tab stays open during the wait, because a tab that closes while the dialog assembles stops the publish. The wait ends when the page shows no publish dialog and no progress toast in 3 reads in a row (one read each 5 s). It stops after 4 hours, after 15 minutes with the same counter, or after 60 s with the dialog open and no sign of work. After the end, when the publishing tab still shows assets as not published after the 120 s check, the tool opens the file again and checks there: the publishing tab can keep old statuses. When the wait does not end, the answer has `done: false`, `verify.run` (`timeout`, `stalled` or `not started`) and the assets that are not published yet; make a new plan to see what is left. The CLI and the MCP server wait 4 hours longer for a publish confirm than for other calls. An MCP client has its own time limit for a tool call: set it above the publish time (for example 2 hours), or read the journal and make a new plan after its time limit. A client that stops waiting earlier gets `DAEMON_UNAVAILABLE`, but the daemon continues the wait: read the journal and the file.
- During a publish of a large library, other calls to the same file wait in the file queue until the publish confirm ends (many minutes). The CLI stops waiting after `timeoutSec` + 600 s and gives `DAEMON_UNAVAILABLE`, while the queued call still runs later. Use `--no-wait` to get `BUSY` at once.
- `library publish` waits while the publish dialog shows "Loading…" or "Loading...". When the change list has an asset whose name contains one of these texts, the plan waits until the time limit and gives `EDITOR_TIMEOUT`. Rename the asset to remove the ellipsis and run the plan again.
- `bindings clean` unbinds only the kinds `missing-variable`, `invisible-paint`, `invisible-effect`, `no-visible-stroke`, `inactive-layout` and `hidden-layer` (default: all but `hidden-layer`). `bindings audit` also reports the kinds `remote-not-enabled` and `old-collection`; `bindings clean` does not remove them (it refuses them with `USAGE`).
- `bindings clean` does not remove every binding that `bindings audit` finds. It skips bindings inside instances (change them in the main component), text range fills and other fields that it does not clean, paints that are not solid, and paint lists with a pattern paint. The plan counts each skipped binding by reason in `skipped`.
- A publish by another editor during the result check of `library unpublish` can pass the check: the tool reads the Plugin API statuses and then REST, and these reads are not atomic. Unpublish while nobody publishes the library. Then run `library unpublish --plan` again with a REST token: it must give "Nothing to unpublish: no asset is published."
- An edit by another editor during or after the last read of a gate before its click is not in the plan: that read is not atomic. For example, `library publish` can then remove the key of a variant that another editor replaced with an exact copy. Run a gate while nobody edits the file.
- If another person inserts a hidden paint with the same variable ahead of the paint that `bindings clean` is about to unbind, the command can unbind the new paint and report success. Run `bindings clean` while nobody edits the file, then run `bindings audit`.
- If the page hangs during confirmation of a bridge action such as `figma_post_comment`, the action can still finish as the daemon stops. Check the file before you try again.

Browser and daemon:

- When Chrome stops answering while it opens a new tab, calls for that file wait until the daemon stops. `session stop` gives `BUSY` while that call runs: stop the daemon process (its `pid` is in `<tool home>/daemon.json`), then run the call again.
- When `loadAllPagesAsync` times out on a very large file, the tool keeps the tab, and each retry of a read times out again until the daemon stops. Run `figma-headless-cli session stop` when no other call runs, then read again with a larger `--timeout`.
- Without a REST token, a full disk after the backup version of a write batch was saved gives "not saved" without the version id. Free space and check Figma’s version history before you retry, because retrying creates another backup version.
- `figma_get_status` can show an old page name or an old name of a selected layer after a rename, until the page or the selection changes. The bridge does not send a rename to the upstream server, because each such event makes that file the active file of the server. Read names with a read tool (for example `figma_get_selection`).
- Refresh in an MCP audit panel uses the file from your last successful audit (`figma_audit_design_system` or `figma_audit_design_system_report`), so an older panel can show a different file after you run another audit. Run the audit again for the file you want to see.
