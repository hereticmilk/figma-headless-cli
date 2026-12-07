# Configure and troubleshoot the daemon

## What needs a REST token

The tool works without a token for the Figma REST API. The config field `restMode` and the environment variable `FIGMA_HEADLESS_CLI_REST_MODE` select the source of the facts that REST can give:

- `auto` (default): REST when `FIGMA_ACCESS_TOKEN` is set, else the page (Plugin API and the editor interface).
- `token`: REST only. A function that needs REST and has no token gives `NEEDS_TOKEN`.
- `no-token`: never REST, also when a token is set.

Without a token, the location proofs, the result checks of the gates and the bridge reads that call REST use the page. A gate check that needs REST and can not run gives `done: false` with `verify.status` `unverified`. FigJam and Slides are not supported: `file create` with `editorType` `figjam` or `slides` and the FigJam and Slides bridge tools give `NOT_SUPPORTED`. These functions need a token and give `NEEDS_TOKEN` without one: comments, Code Connect, version ids and old versions, library analytics, the library lookup by component key, and `library.acceptUpdates`. With `blockWorkFiles: true`, a short URL for a key outside `workFiles` and `scratchKeys` needs a token (else `DENIED_FILE`). The full table: [no-token mode](NO-TOKEN.md).

The daemon reads the variables from its own environment. Set them before the daemon starts. The mode is part of the config hash, so a client with another mode gets `CONFIG_MISMATCH`.

## Configuration

### Config file

The tool reads the config file in this order:

1. The file that the environment variable `FIGMA_HEADLESS_CLI_CONFIG` names. This file must exist.
2. The file `~/.config/figma-headless-cli/config.json`, if it exists. If the variable `XDG_CONFIG_HOME` has a value, that folder replaces `~/.config`.
3. The defaults. The defaults let the tool read each file that your account can open, and write to none.

An unknown field gives `CONFIG_INVALID`, so a typing error cannot change the policy without notice. A relative path resolves against the folder of the config file. The text `~/` at the start of a path is your home folder.

```json
{
  "home": "~/.figma-headless-cli",
  "journalDir": "~/.figma-headless-cli/journal",
  "outputRoots": ["~/work"],
  "workFiles": { "FileKeyAAAAAAAAAAAAAAA": "Design system" },
  "blockWorkFiles": false,
  "scratchKeys": ["ZZZZZZZZZZZZZZZZZZZZZZ"],
  "releasedKeys": [],
  "testFolder": {
    "id": "123456789",
    "name": "bot playground",
    "url": "https://www.figma.com/files/987654321/folder/123456789"
  },
  "draftsProjectId": "11223344",
  "draftsFileNames": ["bot scratch"],
  "testFileNamePattern": "^bot test .+$",
  "branchNames": ["bot scratch branch"],
  "versionSuffix": " (bot)",
  "mcpInstructions": "Work files: Design system. Ask the owner before a write there.",
  "restMode": "auto",
  "unattendedPublish": false
}
```

The table shows the fields. All fields are optional.

| Field                 | Default                 | Meaning                                                                                                                                   |
| --------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `home`                | `~/.figma-headless-cli` | The state root: profile, daemon file, guards, gate codes, screenshots, snapshots.                                                         |
| `journalDir`          | `journal` in the home   | The folder of the journal.                                                                                                                |
| `outputRoots`         | None                    | Folders where the local output tools, for example `figma_export_tokens`, can write. The tool home is always permitted.                    |
| `workFiles`           | None                    | An object with a file key and a name for each work file (see [Protected files](operations.md#protected-files)).                           |
| `blockWorkFiles`      | `false`                 | `true` refuses each access to the work files.                                                                                             |
| `scratchKeys`         | None                    | Keys of files that are write targets. Their branches are also write targets.                                                              |
| `releasedKeys`        | None                    | Keys of other files that you permit as write targets. Their branches are not write targets.                                               |
| `testFolder`          | None                    | The `id`, the exact `name` and the `url` of a Figma folder. A file in this folder is a write target.                                      |
| `draftsProjectId`     | None                    | The project id of your Drafts. `file create` uses it.                                                                                     |
| `draftsFileNames`     | None                    | The names that `file create` can give to a design file in Drafts.                                                                         |
| `testFileNamePattern` | None                    | A regular expression for the names of files that `file create` makes in the test folder. It must start with `^` and end with `$`.         |
| `branchNames`         | None                    | The names that `branch create` can use.                                                                                                   |
| `versionSuffix`       | ` (figma-headless-cli)` | The text after the title of each version that the tool saves.                                                                             |
| `mcpInstructions`     | Empty                   | More lines for the instructions of the MCP server.                                                                                        |
| `restMode`            | `auto`                  | `auto`, `token` or `no-token` (see [What needs a REST token](#what-needs-a-rest-token)).                                                  |
| `unattendedPublish`   | `false`                 | `true`: a `library.publish` confirm needs only the plan code, no `ownerWord` (see [Publish without a person](#publish-without-a-person)). |
| `$schema`             | None                    | The tool accepts this field and does not use it.                                                                                          |

The daemon checks for config changes every 5 seconds and before operation dispatch. After a change, the daemon refuses new calls, lets the calls in progress end, and stops. A later operation that needs a daemon starts one with the new valid configuration. A client whose config is different from the config of the daemon gets `CONFIG_MISMATCH` for operations other than session status and stop.

### Publish without a person

The setting `unattendedPublish` (or `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH`) is for CI. It is off by default. When it is on, a `library.publish` confirm with the plan code needs no `ownerWord`. When `ownerWord` is given (any value, also `N`, empty or `null`), the tool checks it: a clear refusal (for example "wait" or "no") or a text shorter than 2 characters or a value that is not text refuses the confirm and the code stays good. Turn it on only when you accept each publish that the plan shows: the tool can not see a removal of a published variable, and the confirm does not stop for a removal of published assets. The plan, the bind checks, the version before the click and the check after the click stay, and the plan says when the publish removes published assets. The journal records `unattendedPublish: true` and the source (`config` or `env`). Other gates do not change, and a gate on a work file still needs `ownerWord`. Without the environment variable, a change of the config field stops the daemon. A value of `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH` applies to the daemon that starts with it until that daemon stops: to change the mode through the environment, run `figma-headless-cli session stop` first.

### Environment variables

Use these environment variables to configure the daemon and its clients.

| Variable                                | Meaning                                                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIGMA_ACCESS_TOKEN`                    | A Figma personal access token (see [What needs a REST token](#what-needs-a-rest-token)).                                                                            |
| `FIGMA_HEADLESS_CLI_CONFIG`             | The path of the config file.                                                                                                                                        |
| `FIGMA_HEADLESS_CLI_REST_MODE`          | `auto`, `token` or `no-token`. It replaces `restMode` of the config.                                                                                                |
| `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH` | `1` or `true` turns on, `0` or `false` turns off the publish without a person. It replaces `unattendedPublish` of the config. Another value gives `CONFIG_INVALID`. |
| `FIGMA_HEADLESS_CLI_HOME`               | A folder in the state root for a second profile. The folder is then the tool home.                                                                                  |
| `FIGMA_HEADLESS_CLI_CALLER`             | Your name in the journal, for the CLI and the MCP server.                                                                                                           |
| `FIGMA_HEADLESS_CLI_NO_WAIT`            | `1` has the same effect as `--no-wait`.                                                                                                                             |
| `FIGMA_HEADLESS_CLI_IDLE_SEC`           | The time without calls, in seconds, after which the daemon stops. The default is 900.                                                                               |
| `FIGMA_HEADLESS_CLI_NO_DAEMON`          | `1` prevents the start of a daemon. A command that needs one answers `DAEMON_UNAVAILABLE`.                                                                          |
| `FIGMA_HEADLESS_CLI_CHANNEL`            | `chromium` selects the Chromium of Playwright in place of Google Chrome. The package does not install it.                                                           |
| `FIGMA_HEADLESS_CLI_EGRESS_PROXY`       | `0` stops the local proxy that filters the hosts of the headless browser. The DNS rule stays, and the browser uses no proxy (also not the system proxy).            |
| `FIGMA_HEADLESS_CLI_JOURNAL`            | A journal folder that replaces `journalDir`.                                                                                                                        |
| `FIGMA_HEADLESS_CLI_COMPAT_PORT`        | The local port of the figma-console-mcp process. The default is a random port from 20000 to 59990.                                                                  |
| `FIGMA_TOOLSETS`                        | The tool sets that the MCP server lists, as in figma-console-mcp.                                                                                                   |

Five more variables change the page load limits (see [Page load limits](#page-load-limits)).

### Page load limits

By default, each guarded navigation takes a slot from two guards. The guard of the profile permits one load in 20 seconds and 10 loads in 10 minutes. The guard of all profiles of your user account permits one load in 10 seconds and 15 loads in 10 minutes. If the next slot is more than 120 seconds away, the answer is `BUSY`. The 120 seconds apply to one predicted delay. Total queue time can be longer.

When Figma shows a CDN block page, the tool stops all page loads of the profile for 60 minutes by default. The answer is `NAVIGATION_FAILED`. When capture succeeds, the tool saves the block page in the folder `blocks` of the tool home. Do not try again in a loop.

Most named reads keep the file open in its tab, so later calls for the same file need no page load. The command `auth status` loads one page for each call. The tool loads only the short form of a file URL, without the file name.

The limits are fixed. The variables `FIGMA_HEADLESS_CLI_NAV_MIN_MS`, `FIGMA_HEADLESS_CLI_NAV_MAX_10MIN`, `FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS`, `FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN` and `FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN` change them only in the test runs of the package (`FIGMA_HEADLESS_CLI_TEST_RUN`). The defaults come from the blocks during development.

`FIGMA_HEADLESS_CLI_NAV_TRACE=1` writes one line per navigation to `nav-log.jsonl` next to the journal folder (status, header names and sizes, addresses; no header values). Use it only to analyse a CDN block. The daemon reads it at its start: stop the daemon (`figma-headless-cli session stop`), then run the next command with the variable set, so that the new daemon starts with the trace.

## Troubleshooting

The table shows the error codes that you see most and what to do.

| Error code               | Cause                                                                         | What to do                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `NOT_LOGGED_IN`          | Figma shows the login page.                                                   | Run `figma-headless-cli auth login`.                                                              |
| `BROWSER_LAUNCH_FAILED`  | The browser did not start.                                                    | Install Google Chrome. Read the message of the error.                                             |
| `PROFILE_LOCKED`         | A different run uses the profile.                                             | Stop that run. Use one daemon for each profile.                                                   |
| `DAEMON_UNAVAILABLE`     | The daemon did not start or did not answer.                                   | Read the file `daemon.log` in the tool home. After a write call, examine the file in Figma first. |
| `NAVIGATION_FAILED`      | A page load failed, or the Figma CDN blocked the profile.                     | Read the message. After a CDN block, wait for the configured cooldown.                            |
| `BUSY`                   | The file is busy, the daemon stops, or no page load slot is free in time.     | Wait, then try again. Use the open files.                                                         |
| `EDITOR_TIMEOUT`         | The editor was not ready in time.                                             | Give a larger `--timeout`.                                                                        |
| `PLUGIN_API_UNAVAILABLE` | The page has no Plugin API, for example in a file that you can only view.     | Use a file that you can edit.                                                                     |
| `URL_REJECTED`           | The URL is not an `https://www.figma.com/` URL of a file.                     | Give the URL of a Figma file.                                                                     |
| `DENIED_FILE`            | The file is not a permitted target, or the key does not match the open file.  | Examine `--expect-file-key` and the write targets of the config.                                  |
| `CONFIG_INVALID`         | The config file is missing, is not valid JSON, or has an unknown field.       | Correct the file that the message names.                                                          |
| `CONFIG_MISMATCH`        | The daemon runs with a different config.                                      | Run `figma-headless-cli session stop`, then run the command again.                                |
| `READ_VIOLATION`         | A read tried to change the file.                                              | Use a named read command, or the write class.                                                     |
| `CONFIRM_REQUIRED`       | A gate call has no `--plan` and no `--confirm`, or the owner word is missing. | Give one of the two options. For a destructive gate, give `--owner-word`.                         |
| `CONFIRM_INVALID`        | The code is unknown, used or too old, or the facts changed after the plan.    | Make a plan again.                                                                                |
| `GATE_REJECTED`          | The gate cannot run, for example without a REST token.                        | Read the message.                                                                                 |
| `VERSION_FAILED`         | The tool could not save the version. The action did not run.                  | Read the cause in the details of the error, then try again.                                       |
| `UI_CHANGED`             | A control of the Figma interface was not found.                               | Report an issue with the message of the error.                                                    |
| `SCRIPT_ERROR`           | A script failed, or its result is too large.                                  | Read the message.                                                                                 |

`SCRIPT_ERROR` with a message that starts with `RESULT_TOO_LARGE` means that the result is too large. Request fewer nodes or fields. A raw `plugin eval` result allows 204,800 UTF-16 code units of JSON text. A named read can allow more.

## Sign-in session

`figma-headless-cli auth login` waits 300 seconds for the login by default. The login needs exclusive access to the browser profile: it stops the daemon, so finish active calls before you start it. Run `figma-headless-cli auth status` and look for `"loggedIn": true`. The response also includes the actual tool home (`toolHome`).

The session stays in a Chrome profile, by default `~/.figma-headless-cli/profile/`. Treat the profile as a credential: anyone who can use it can act as you in Figma.

For CI, use a self-hosted runner where you ran `figma-headless-cli auth login` once. Sign in with a separate Figma account that has access only to the files of the jobs.

## Remove your local session

1. Close MCP clients and stop scripts that could restart the daemon. Finish any active login.
2. Run `figma-headless-cli session stop`. If it returns `BUSY`, wait for active calls to finish and try again.
3. Run `figma-headless-cli session status` with the same configuration. Wait until it reports `"running": false`.
4. Remove the `profile` directory under the tool home for that session.
