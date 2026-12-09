# figma-headless-cli

<img src="https://raw.githubusercontent.com/hereticmilk/figma-headless-cli/main/docs/assets/cover.png" alt="An AI agent, scripts and CI, and a design tokens repo work with a Figma file through figma-headless-cli, while you edit the same file" width="100%">

**Headless Figma automation for CI, scripts, and agents.**

Publish, merge, diff and restore your Figma design system from scripts, CI and agents. Keep it in sync between code and Figma with no person in the loop, in both directions: from your repository to Figma (variables, versions) and from Figma to your code (variables, token export, diff). figma-headless-cli runs the Figma web editor in headless Chrome with your account, and gives you one set of commands through a CLI, a local HTTP API, and an MCP server. It is for design system teams, developers who automate Figma, and people who build AI agents. It reads and changes Figma Design files: variables, components, library publish, branches, and versions.

You can use it to:

- Sync design tokens from your repository to Figma variables in CI, and publish the library with a confirmation that records the approval of a person, without opening Figma.
- Read variables from Figma and export them as tokens, so a change in Figma reaches your repository.
- Let an AI agent edit a design file through MCP, with a version saved before each batch of edits to a file.
- Find hidden or broken variable bindings in a file. Remove hidden or dead variable bindings of supported kinds ([known gaps](docs/operations.md#known-limitations)).
- Compare a file before and after a change with snapshots and a diff.
- Accept library updates in the files that use the library.
- Restore a version after a wrong change.
- Review the changes of a branch and merge it into the main file.

## Use with your agent

Add the MCP server to your agent with one command. Then sign in once (see [Sign in](#sign-in)).

```sh
# Claude Code
claude mcp add figma-headless-cli -- figma-headless-cli-mcp

# Codex
codex mcp add figma-headless-cli -- figma-headless-cli-mcp
```

For Cursor, add the server to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "figma-headless-cli": { "type": "stdio", "command": "figma-headless-cli-mcp" }
  }
}
```

More clients and options: [MCP setup](docs/clients.md#use-an-mcp-client).

## Install

```sh
npm i -g figma-headless-cli
```

Or with Homebrew:

```sh
brew install hereticmilk/tap/figma-headless-cli
```

You need Node.js 26 or later, Google Chrome, and a Figma account with access to the file.

## Sign in

```sh
figma-headless-cli auth login
figma-headless-cli auth status
```

Sign in once in the Chrome window. The session stays in a local Chrome profile: treat it as a credential. See [sign-in session](docs/configuration.md#sign-in-session).

## Automate from scripts and CI

- **One set of commands**: the CLI, a local HTTP API and the MCP server run the same commands. See [CLI, HTTP and MCP](docs/clients.md).
- **Safe writes**: the default configuration writes nothing, and a version is saved before each batch of edits to a file. See [writes](docs/operations.md#write).
- **Two-step actions**: publish, merge, restore and other UI actions run as a plan and a confirmation, with a version saved first. See [confirmations](docs/operations.md#gate).
- **Runs in CI**: sign in once on your runner, then each job runs headless. See [sign-in session](docs/configuration.md#sign-in-session).

## Features

We checked the other tools on 2026-12-06 in their public docs and source, and the official Figma MCP server again on 2026-12-09. "No" means that the sources do not show the feature. The full table and the sources are in [docs/comparison.md](docs/comparison.md).

| Feature                                                                  | figma-headless-cli | figma-console-mcp | Figma MCP server | Framelink | Talk to Figma | figma-use | silships/figma-cli |
| ------------------------------------------------------------------------ | ------------------ | ----------------- | ---------------- | --------- | ------------- | --------- | ------------------ |
| Writes with no Figma Desktop, plugin or window                           | Yes                | No                | Partial          | No        | No            | No        | No                 |
| Writes from your own scripts and CI, headless                            | Yes                | No                | Partial          | No        | No            | No        | No                 |
| Library publish and unpublish                                            | Yes                | No                | No               | No        | No            | No        | No                 |
| Accept library updates                                                   | Yes                | No                | No               | No        | No            | No        | No                 |
| Branch merge                                                             | Yes                | No                | No               | No        | No            | No        | No                 |
| Version restore                                                          | Yes                | No                | No               | No        | No            | No        | No                 |
| A version before each batch of writes                                    | Yes                | No                | No               | No        | No            | No        | No                 |
| Compare snapshots, branches and the live file, with Inspect-style output | Yes                | Partial           | No               | No        | No            | Partial   | Partial            |
| File snapshots (save the state of pages before a change)                 | Yes                | No                | No               | No        | No            | No        | Yes                |
| Writes to files                                                          | Yes                | Yes               | Partial          | No        | Yes           | Yes       | Yes                |
| Variables, read and write                                                | Yes                | Yes               | Partial          | No        | No            | Partial   | Partial            |
| Compact output for agents                                                | Yes                | Yes               | Partial          | Yes       | Partial       | Partial   | Partial            |
| CLI                                                                      | Yes                | No                | No               | No        | No            | Yes       | Yes                |

More in figma-headless-cli:

- **Protected files**: mark files that the tool changes only with an explicit opt-in, or not at all. See [configuration](docs/configuration.md#config-file).
- **No token for most commands**: a Figma REST token is optional. See [no-token mode](docs/NO-TOKEN.md).
- **Compact output**: reads give small answers for agents. See [compact output](docs/COMPACT.md).

## Not supported

FigJam and Slides files.

## Commands

The core commands. The CLI column gives the command words only: the parameters of each command are in the [core API contract](spec/openapi.yaml), and the common options in [CLI, HTTP and MCP](docs/clients.md#use-the-cli). `figma-headless-cli help` also lists the bridge tools, such as `figma_get_variables` and `figma_export_tokens`.

<!-- commands:start -->

| Command                 | What it does                                                     | CLI command words                               | HTTP                           | MCP                     |
| ----------------------- | ---------------------------------------------------------------- | ----------------------------------------------- | ------------------------------ | ----------------------- |
| `auth.login`            | Sign in to Figma in a Chrome window.                             | `figma-headless-cli auth login`                 | CLI only                       | CLI only                |
| `auth.status`           | Check whether the saved profile is signed in.                    | `figma-headless-cli auth status`                | `POST /auth/status`            | `auth_status`           |
| `bindings.audit`        | Find hidden and broken variable bindings.                        | `figma-headless-cli bindings audit URL`         | `POST /bindings/audit`         | `bindings_audit`        |
| `bindings.clean`        | Remove hidden or dead variable bindings of the supported kinds.  | `figma-headless-cli bindings clean URL`         | `POST /bindings/clean`         | `bindings_clean`        |
| `branch.changes`        | Read the changes of a branch.                                    | `figma-headless-cli branch changes URL`         | `POST /branch/changes`         | `branch_changes`        |
| `branch.create`         | Create a branch.                                                 | `figma-headless-cli branch create URL`          | `POST /branch/create`          | `branch_create`         |
| `branch.list`           | List the branches of a file.                                     | `figma-headless-cli branch list URL`            | `POST /branch/list`            | `branch_list`           |
| `branch.merge`          | Merge a branch into the main file.                               | `figma-headless-cli branch merge URL`           | `POST /branch/merge`           | `branch_merge`          |
| `components.get`        | Read one component and its properties.                           | `figma-headless-cli components get URL`         | `POST /components/get`         | `components_get`        |
| `components.list`       | List the local components.                                       | `figma-headless-cli components list URL`        | `POST /components/list`        | `components_list`       |
| `file.create`           | Create a design file.                                            | `figma-headless-cli file create`                | `POST /file/create`            | `file_create`           |
| `file.info`             | Read the facts of a file.                                        | `figma-headless-cli file info URL`              | `POST /file/info`              | `file_info`             |
| `file.open`             | Open a file and wait for the editor.                             | `figma-headless-cli file open URL`              | `POST /file/open`              | `file_open`             |
| `file.pages`            | List the pages of a file.                                        | `figma-headless-cli file pages URL`             | `POST /file/pages`             | `file_pages`            |
| `file.reload`           | Reload a file from the server.                                   | `figma-headless-cli file reload URL`            | `POST /file/reload`            | `file_reload`           |
| `library.acceptUpdates` | Accept all waiting library updates.                              | `figma-headless-cli library accept-updates URL` | `POST /library/accept-updates` | `library_acceptUpdates` |
| `library.publish`       | Publish the library of a file.                                   | `figma-headless-cli library publish URL`        | `POST /library/publish`        | `library_publish`       |
| `library.status`        | Show the libraries of a file and waiting updates.                | `figma-headless-cli library status URL`         | `POST /library/status`         | `library_status`        |
| `library.unpublish`     | Unpublish the library of a file.                                 | `figma-headless-cli library unpublish URL`      | `POST /library/unpublish`      | `library_unpublish`     |
| `nodes.find`            | Find nodes by name and type.                                     | `figma-headless-cli nodes find URL`             | `POST /nodes/find`             | `nodes_find`            |
| `nodes.get`             | Read nodes by id.                                                | `figma-headless-cli nodes get URL`              | `POST /nodes/get`              | `nodes_get`             |
| `nodes.rebind`          | Bind node fields to variables.                                   | `figma-headless-cli nodes rebind URL`           | `POST /nodes/rebind`           | `nodes_rebind`          |
| `nodes.tree`            | Read the tree under a node.                                      | `figma-headless-cli nodes tree URL`             | `POST /nodes/tree`             | `nodes_tree`            |
| `plugin.eval`           | Run a Plugin API script.                                         | `figma-headless-cli plugin eval URL`            | `POST /plugin/eval`            | `plugin_eval`           |
| `screenshot`            | Export a node as PNG, or capture the visible area of the editor. | `figma-headless-cli screenshot URL`             | `POST /screenshot`             | `screenshot`            |
| `session.status`        | Show the state of the daemon.                                    | `figma-headless-cli session status`             | `POST /session/status`         | `session_status`        |
| `session.stop`          | Stop the daemon and its browser.                                 | `figma-headless-cli session stop`               | `POST /session/stop`           | `session_stop`          |
| `snapshot.save`         | Save a snapshot of pages for a later diff.                       | `figma-headless-cli snapshot save URL`          | `POST /snapshot/save`          | `snapshot_save`         |
| `variables.collections` | List the local variable collections.                             | `figma-headless-cli variables collections URL`  | `POST /variables/collections`  | `variables_collections` |
| `variables.get`         | Read one variable.                                               | `figma-headless-cli variables get URL`          | `POST /variables/get`          | `variables_get`         |
| `variables.list`        | List the local variables.                                        | `figma-headless-cli variables list URL`         | `POST /variables/list`         | `variables_list`        |
| `variables.setValues`   | Set the values of variables.                                     | `figma-headless-cli variables set-values URL`   | `POST /variables/set-values`   | `variables_setValues`   |
| `version.list`          | List the versions of a file.                                     | `figma-headless-cli version list URL`           | `POST /version/list`           | `version_list`          |
| `version.restore`       | Restore a version.                                               | `figma-headless-cli version restore URL`        | `POST /version/restore`        | `version_restore`       |
| `version.save`          | Save a named version.                                            | `figma-headless-cli version save URL`           | `POST /version/save`           | `version_save`          |

<!-- commands:end -->

## Docs

- [CLI, HTTP and MCP](docs/clients.md)
- [Writes, confirmations, snapshots and diff](docs/operations.md)
- [Configuration and troubleshooting](docs/configuration.md)
- [No-token mode](docs/NO-TOKEN.md)
- [Compact output](docs/COMPACT.md)
- [Changelog](CHANGELOG.md)
- [Contributing](https://github.com/hereticmilk/figma-headless-cli/blob/main/CONTRIBUTING.md)

## Compare

See [how figma-headless-cli compares with other tools](docs/comparison.md).

## License

[Apache-2.0](LICENSE). The copyright holder and the third-party notices are in [NOTICE](NOTICE).

figma-headless-cli is an independent project. It is not affiliated with or endorsed by Figma.
