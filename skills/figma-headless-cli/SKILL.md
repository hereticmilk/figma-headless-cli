---
name: figma-headless-cli
description: "Use when an agent must read or change Figma without Figma Desktop: figma-headless-cli tools over HTTP, CLI or MCP, with classes read, write and gate."
metadata:
  author: "figma-headless-cli authors"
  tags: "figma, figma-headless-cli, mcp, headless, design-system"
---

# figma-headless-cli for agents

figma-headless-cli is the Figma tool for all agents. It drives Figma in a headless browser through one local daemon. Figma Desktop and a plugin are not necessary. The `figma_*` tool names and inputs are the names and inputs of figma-console-mcp 2.5.1, so older skills keep working. Start page: `docs/START.md` of the package. All operations: `docs/REFERENCE.md` (`npm run gen`).

## Instructions

1. Choose the entry point. MCP client: use the `figma-headless-cli` MCP server. Other agent or script: HTTP `POST /<route>` or `bin/figma-headless-cli call <id> --input '<json>'`. The name, the input and the output are the same on all three.
2. Get the session state: `auth.status` (MCP `auth_status`). If `loggedIn` is false, stop. Ask the owner to run `bin/figma-headless-cli auth login`. Do not log in yourself.
3. Open the file: `figma_navigate { url }`. It opens the file headless and pins it as the target of the `figma_*` tools. Nobody selects in the headless session: for tools that use the current selection, call `figma_cli_select_nodes { nodeIds }` first.
4. Choose the tool:
   - Variables, nodes, components, pages, versions, branches: the core reads (`variables.list`, `nodes.find`, `components.list`, `version.list`, `branch.changes`). They are fast and typed.
   - Lint, audits, screenshots, tokens, FigJam, Slides, component sets, slots, annotations, Code Connect: use the `figma_*` tool of that name.
   - Diff or changelog of two versions, a branch or the live file: `figma_cli_diff` / `figma_cli_changelog` (figdiff in figma-headless-cli, read class, no REST token).
   - Free scripts: `figma_execute` (write class) or `plugin.eval` with `class: "read"`. Use a named tool first.
5. Obey the class of the tool (`x-figma-headless-cli-class` in the contract, "Class" in REFERENCE.md):
   - read: any file that the core lets open. With `blockWorkFiles: true` in the user config, the work files give `DENIED_FILE` also for reads. A short URL `/design/<key>/` needs `FIGMA_ACCESS_TOKEN` in the environment of the daemon.
   - write: only the test folder, the scratch files and the released keys of the user config. A work file of the config needs `--work-file` (core) and else gives `DENIED_FILE`. Do not try to go around it. Core writes need `write: true`, `expectFileKey`, `label`. `figma_*` writes take the target from their own `fileKey` / `fileKeys` / `fileUrl`, else from the last `figma_navigate`.
   - gate: call with `plan: true` first. Read the plan. Show the plan to the owner and wait for the approval, also in the test folder or a scratch file (docs/operations.md, "Gates"). Then confirm with `confirm: "<code>"`. Use only a code that the owner approves. A comment (`figma_post_comment`, `figma_delete_comment`) is a message to people: always get the yes of the owner first. The Code Connect gates run the CLI of the repo with the token of the owner. Ask the owner in the chat. Then confirm with the code and `ownerWord` (the owner's words). A code works once, for 15 minutes, for one file, one action and the same parameters.
6. Destructive operations (`figma_delete_variable_collection`, `figma_delete_slide`, `figma_delete_comment`, `figma_unpublish_code_connect`, core library publish and unpublish, branch merge): ask the owner for each case, then confirm with the code and `ownerWord`. Deletes of single layers in a task are normal writes.
7. Set your name: header `X-Figma-Headless-Cli-Caller`, or `FIGMA_HEADLESS_CLI_CALLER` for the CLI and the MCP server. The journal keeps it.
8. If the file is busy and you can not wait, send `X-Figma-Headless-Cli-Wait: no` and expect `BUSY`.
9. Stop at once at a login wall, a captcha or a block page. Report the text. Do not retry in a loop.
10. Never print or copy the profile folder, the daemon token or cookies.

## Examples

Read the variables of a file (MCP):

```text
figma_navigate { "url": "https://www.figma.com/design/<key>/" }
figma_get_variables { "format": "summary" }
```

Change a fill in a test file (CLI, write class):

```sh
bin/figma-headless-cli call figma_navigate --input '{"url":"https://www.figma.com/design/<test key>/"}'
bin/figma-headless-cli call figma_set_fills --input '{"nodeId":"12:3","fills":[{"type":"SOLID","color":"#1463FF"}]}'
```

Post a comment (gate, two steps; a comment is a message to people, so the confirm needs the owner's words):

```sh
bin/figma-headless-cli call figma_post_comment --input '{"fileUrl":"<url>","message":"Check spacing","plan":true}'
# show the plan to the owner in the chat and wait for the owner's yes; then, with the code and the owner's words:
bin/figma-headless-cli call figma_post_comment --input '{"fileUrl":"<url>","message":"Check spacing","confirm":"<CODE>","ownerWord":"<the owner's words>"}'
```

Errors you will see: `DENIED_FILE` (work file or file outside the test project), `CONFIRM_REQUIRED` / `CONFIRM_INVALID` (gate), `READ_VIOLATION` (a read tried to change the file), `BUSY`, `NOT_LOGGED_IN`.
