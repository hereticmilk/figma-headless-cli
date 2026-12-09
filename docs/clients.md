# Call operations from a script or an MCP client

## Use the CLI

Most commands have a group, a command word, the URL of the file, and options.

```sh
URL="https://www.figma.com/design/FILE_KEY/"
figma-headless-cli file info "$URL"
figma-headless-cli file pages "$URL"
figma-headless-cli variables collections "$URL"
figma-headless-cli variables list "$URL" --collection "Colors" --limit 50
figma-headless-cli nodes find "$URL" --type FRAME --name "Button" --limit 20
figma-headless-cli nodes get "$URL" --ids 1:2,1:3
figma-headless-cli nodes tree "$URL" --root 1:2 --depth 3
figma-headless-cli components list "$URL" --name "Button"
figma-headless-cli screenshot "$URL" --node 1:2 --scale 2 --out "$PWD/button.png"
figma-headless-cli plugin eval "$URL" --code 'return figma.root.children.length'
```

Before you run the examples, replace the sample node IDs and collection names with values from your file. Replace the URL placeholder below.

- `FILE_KEY`: the key of your file, which is the part of the file URL after `/design/`

An operation id with a capital letter has a command word with a hyphen: `variables.setValues` is `variables set-values`. The path of `--out` must end with `.png`, and the file must not exist. Give an absolute path: the daemon writes the file, so it resolves a relative path from the folder of the daemon, not from your folder.

The `call` form takes an operation id and the input as JSON. Use this form for the bridge tools.

```sh
figma-headless-cli call figma_navigate \
  --input '{"url":"https://www.figma.com/design/FILE_KEY/"}'
figma-headless-cli call figma_get_variables --input '{"format":"summary"}'
figma-headless-cli call variables.list \
  --input '{"url":"https://www.figma.com/design/FILE_KEY/","limit":50}'
```

The tool `figma_navigate` opens a file. Later bridge calls can use that file as the active file for the same caller. An explicit target can select a different file. The value `--input @FILE` reads the JSON from a file. The `call` form refuses other options than `--input`, `--raw`, `--caller` and `--no-wait` (`USAGE`); give `timeoutSec` inside `--input`.

Each CLI operation prints one JSON envelope. The help command prints a text list. A success has `"ok": true`, the operation id in `command`, the result in `data`, and run data in `meta`. An error looks like this:

```json
{
  "ok": false,
  "command": "version.save",
  "error": {
    "code": "USAGE",
    "message": "version.save is a write command: give --write, --expect-file-key and --label."
  }
}
```

The exit code is 0 for a success, 2 for the error code `USAGE`, and 1 for each other error. A bridge tool that reports its own failure (`isError`) gives the error code `TOOL_ERROR`. Its `error.details.result` holds the tool result, and a gate confirmation also has `error.details.gate`.

The table shows the options that apply to many commands.

| Option              | Meaning                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------- |
| `--timeout SECONDS` | Time limit for the editor to become ready. The default is 90 seconds.                   |
| `--caller NAME`     | Your name in the journal. The default is `cli`.                                         |
| `--no-wait`         | If the file is busy, the answer is `BUSY` immediately. The call does not wait.          |
| `--input JSON`      | The input of the `call` form.                                                           |
| `--code-file FILE`  | For `plugin eval`: reads the script from a file. `--code` gives it on the command line. |

For example, `--expect-file-key` sets `expectFileKey`. These options are different: `--timeout` sets `timeoutSec`, `--node` sets `nodeId`, `--root` sets `rootId`, and `--budget` sets `budgetSec`. Operation responses are always JSON (there is no option for it). The generic form `figma-headless-cli call <op-id> --input <json>` reads only `--input`, `--raw`, `--caller` and `--no-wait`. For the inputs of each core operation, see [spec/openapi.yaml](../spec/openapi.yaml).

## Use the HTTP API

A command that needs the daemon starts it if it does not run. The command `figma-headless-cli serve` runs the daemon in the foreground. The daemon listens on `127.0.0.1` only. It has one browser, one tab for each file, and one queue for each file. The default idle timeout is 900 seconds. `figma-headless-cli session status` shows its state, and `figma-headless-cli session stop` stops it.

If a browser page does not answer or does not close within its time limit, the daemon stops (fail-stop). The calls that arrive then get `BUSY` with `error.details.failStop` (the reason). The open tabs of all files are lost. The next command starts a new daemon.

The daemon writes its port and a bearer token to the file `daemon.json` in the tool home (mode 0600). The token is a secret. The example uses the default tool home, `curl`, and `jq`. Start the daemon in one terminal if it is not running.

```sh
figma-headless-cli serve
```

Run the request in another terminal.

```sh
(
  D=~/.figma-headless-cli/daemon.json
  port=$(jq -er '.port | numbers | select(. > 0 and . <= 65535)' "$D") || exit 1
  token=$(jq -er '.token | strings | select(length > 0)' "$D") || exit 1
  # The token goes on stdin (printf is a shell builtin): process arguments are visible to other local users.
  printf 'Authorization: Bearer %s\n' "$token" | curl -sS -X POST "http://127.0.0.1:$port/file/pages" \
    -H @- \
    -H "X-Figma-Headless-Cli-Caller: my-script" \
    -H "content-type: application/json" \
    -d '{"url":"https://www.figma.com/design/FILE_KEY/"}'
)
```

The API obeys these rules:

- Each request is a `POST` with a JSON object as the body. The answer is the same envelope that the CLI prints.
- The route of a core operation has its command words, for example `/variables/set-values` and `/screenshot`. A bridge tool has the route `/tools/TOOL_NAME`.
- The header `Authorization: Bearer TOKEN` is necessary. A wrong token gives HTTP 401.
- The header `X-Figma-Headless-Cli-Caller` gives your name for the journal.
- The header `X-Figma-Headless-Cli-Wait: no` gives `BUSY` (HTTP 409) immediately when the file is busy.
- The header `X-Figma-Headless-Cli-Protocol` is optional. With a value other than the protocol of the daemon (now `7`), the call gives `CONFIG_MISMATCH`.

For authenticated calls to an operation, use this HTTP status mapping.

| Status | Result or error code                                                              |
| ------ | --------------------------------------------------------------------------------- |
| 200    | Success                                                                           |
| 400    | `USAGE`, `URL_REJECTED`                                                           |
| 403    | `DENIED_FILE`, `WRITE_REJECTED`, `CLICK_REJECTED`, `GATE_REJECTED`, `NEEDS_TOKEN` |
| 404    | `NOT_FOUND`                                                                       |
| 409    | `BUSY`, `READ_VIOLATION`, `CONFIRM_REQUIRED`, `CONFIRM_INVALID`                   |
| 501    | `NOT_IMPLEMENTED`, `NOT_SUPPORTED`                                                |
| 502    | `TOOL_ERROR` (the bridge tool reported an error)                                  |
| 500    | Other operation errors                                                            |

The contract of the core operations is [spec/openapi.yaml](../spec/openapi.yaml). The npm package has the full contract, with the bridge tools, in `dist/compat/spec/openapi.full.yaml`. In a source checkout, `npm run gen` writes `compat/spec/openapi.full.yaml` and the reference `docs/REFERENCE.md`.

## Use an MCP client

The command `figma-headless-cli-mcp` is an MCP server that uses stdio. It is a client of the daemon, and it starts the daemon if necessary.

For Claude Code, run this command:

```sh
claude mcp add figma-headless-cli \
  -e FIGMA_HEADLESS_CLI_CALLER=claude-code -- figma-headless-cli-mcp
```

Or add the server to the file `.mcp.json` of a project:

```json
{
  "mcpServers": {
    "figma-headless-cli": {
      "type": "stdio",
      "command": "figma-headless-cli-mcp",
      "env": { "FIGMA_HEADLESS_CLI_CALLER": "claude-code" }
    }
  }
}
```

For Codex, run this command:

```sh
codex mcp add figma-headless-cli \
  --env FIGMA_HEADLESS_CLI_CALLER=codex -- figma-headless-cli-mcp
```

Or add the server to the file `~/.codex/config.toml`:

```toml
[mcp_servers.figma-headless-cli]
command = "figma-headless-cli-mcp"
env = { FIGMA_HEADLESS_CLI_CALLER = "codex" }
```

For Cursor, add the server to the file `~/.cursor/mcp.json`, or to `.cursor/mcp.json` of a project:

```json
{
  "mcpServers": {
    "figma-headless-cli": {
      "type": "stdio",
      "command": "figma-headless-cli-mcp",
      "env": { "FIGMA_HEADLESS_CLI_CALLER": "cursor" }
    }
  }
}
```

These examples assume that the client can find both Node.js and the MCP server on its search path. For a desktop client, find their absolute paths in your configured shell.

```sh
command -v node
command -v figma-headless-cli-mcp
```

Set the stdio command to the absolute path of Node.js. Use the absolute path of the MCP server as its only argument.

The MCP server obeys these rules:

- A bridge tool keeps its name. A core operation has its id with `_` in place of `.`, because some MCP clients do not accept a dot in a tool name. Thus `variables.list` is the tool `variables_list`.
- The operation `auth.login` is not an MCP tool. It opens a window, so a person must run it from the CLI.
- The server lists the core operations, the own tools and the core tool set of figma-console-mcp. The tool `figma_enable_toolsets` adds tool sets. `FIGMA_TOOLSETS=all` enables all tool sets. The server still hides app tools from clients without MCP Apps support. App tools (`_meta.ui`) always give the raw result, because their views parse it. The view of `figma_audit_design_system` (dashboard) was checked in the MCP Inspector 2.15.0 web client on 2026-12-06 (`compat/scripts/inspector-app-check.ts`). The Token Browser tools are not offered (`NOT_SUPPORTED`): use `figma_get_variables`, the core `variables.*` operations and `figma_export_tokens`.
- Use `figma_navigate` to select the file for bridge calls that use the active file.
- For a core operation, read the JSON text in `content`. Object results also appear in `structuredContent`. A bridge result with a content array passes through directly. A bridge tool error (`TOOL_ERROR`) gives the tool result with `isError: true`; a gate confirmation adds a text block with its gate data. For daemon errors, read the error envelope in the text content.
- The server adds its process id to the caller name, for example `claude-code@1234`. Thus two sessions do not share the file of `figma_navigate`.
- After a change of the config file, connect the MCP server again.

The table shows one core operation and one bridge tool on the three entry points.

| Entry point | Core operation `variables.list`         | Bridge tool `figma_get_variables`                          |
| ----------- | --------------------------------------- | ---------------------------------------------------------- |
| CLI         | `figma-headless-cli variables list URL` | `figma-headless-cli call figma_get_variables --input JSON` |
| HTTP API    | `POST /variables/list`                  | `POST /tools/figma_get_variables`                          |
| MCP         | Tool `variables_list`                   | Tool `figma_get_variables`                                 |

## Find an operation

The tool has 200 operations: 35 core operations, the 160 tools of figma-console-mcp 2.5.1 and 5 own tools. Run `figma-headless-cli help` to list their names and classes.
