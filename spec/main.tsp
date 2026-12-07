// Contract of figma-headless-cli. Each CLI command is one operation: POST /<group>/<command>.
// The daemon (`figma-headless-cli serve`, 127.0.0.1, bearer token from a 0600 file) serves exactly these routes.
// x-figma-headless-cli-class: read = no change in Figma (enforced at run time: membrane + edit gate); write = changes a file (needs --write,
//   --expect-file-key, --label; journal; version saved before the first write); gate = owner confirmation each time
//   (two steps: --plan returns a one-time code, --confirm <code> acts); by-flag = plugin eval; session = daemon control.
// x-figma-headless-cli-destructive: true for a destructive gate (owner approval): the confirm needs ownerWord.
// x-figma-headless-cli-daemon: false when the operation runs only in the CLI (no daemon route; HTTP gives NOT_FOUND).
// x-figma-headless-cli-fragile: true when the operation drives interface elements that have no ARIA role or name.
// Emit: `npm run spec` -> spec/openapi.yaml. Decorators: node_modules/@typespec/{http,openapi,openapi3}/README.md (1.18.0).
import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";

using Http;
using OpenAPI;

@service(#{ title: "figma-headless-cli" })
@info(#{ version: "0.2.0" })
@useAuth(BearerAuth)
@doc("CLI and local daemon that drive Figma in headless Chrome. The CLI prints the response body as JSON on stdout. Daemon: 127.0.0.1 only, bearer token from <tool home>/daemon.json (mode 0600; tool home = the state root of the user config, default ~/.figma-headless-cli). Request headers: X-Figma-Headless-Cli-Caller: <name> (written into the journal of write and gate calls); X-Figma-Headless-Cli-Wait: no (a call on a busy file gets BUSY at once instead of a queue place). Calls for one file run in a queue; calls for different files run at the same time.")
namespace FigmaCli;

// ---------- Shared types ----------

@doc("A https://www.figma.com/ URL. The CLI rejects other hosts and other schemes.")
@pattern("^https://www\\.figma\\.com/")
scalar FigmaUrl extends string;

@doc("Figma file key or branch key.")
@pattern("^[A-Za-z0-9]{10,64}$")
scalar FigmaKey extends string;

@doc("Figma node id, for example 2165:93.")
@pattern("^[0-9I;:-]+$")
scalar NodeId extends string;

enum OperationClass {
  read,
  write,
  gate,
  session,
}

enum EditorType {
  design,
  board,
  slides,
  site,
  make,
  proto,
  other,
}

enum BrowserChannel {
  chrome,
  chromium,
}

enum ErrorCode {
  USAGE,
  URL_REJECTED,
  NOT_LOGGED_IN,
  LOGIN_TIMEOUT,
  BROWSER_LAUNCH_FAILED,
  PROFILE_LOCKED,
  NAVIGATION_FAILED,
  EDITOR_TIMEOUT,
  PLUGIN_API_UNAVAILABLE,
  WRITE_REJECTED,
  CLICK_REJECTED,
  GATE_REJECTED,
  NOT_IMPLEMENTED,
  SCRIPT_ERROR,
  READ_VIOLATION,
  DENIED_FILE,
  CONFIRM_REQUIRED,
  CONFIRM_INVALID,
  DAEMON_UNAVAILABLE,
  NOT_FOUND,
  UI_CHANGED,
  BUSY,
  VERSION_FAILED,
  INTERNAL,
  CONFIG_INVALID,
  CONFIG_MISMATCH,
  NEEDS_TOKEN,
  NOT_SUPPORTED,
  @doc("A bridge tool of the upstream reported an error (isError). error.details.result is the upstream result; a gate confirm also has error.details.gate.")
  TOOL_ERROR,
}

@doc("Facts about the run. No personal data.")
model RunMeta {
  @doc("Wall time of the command in ms.") durationMs: int32;
  browser: {
    channel: BrowserChannel;
    headless: boolean;
    @doc("Browser version string, for example 158.0.8127.91.") version?: string;
  };
  @doc("Peak resident memory of the browser process tree in MiB, sampled each 500 ms (auth login only; daemon answers do not have it: session status gives the current memory).") peakRssMiB?: float64;
  @doc("True when the command ran in the daemon.") daemon?: boolean;
  @doc("True when the daemon already had the file open (no load).") warm?: boolean;
  @doc("Multiplayer frames that the page sent during the command. For a named read: frames from Figma's own engine (seen 2026-12-03: getMainComponentAsync on instances sends node changes); the script itself writes nothing (membrane).") multiplayerFrames?: int32;
  @doc("ms that the call waited in the queue of its file (another call for the same file was running).") queuedMs?: int32;
  @doc("Read operations: compact (default; data and dict follow docs/COMPACT.md) or raw (input raw: true). Absent for the other classes.") format?: "raw" | "compact";
}

@doc("Success envelope.")
model Ok<T> {
  ok: true;
  @doc("Command id, for example file.open.") command: string;
  data: T;
  meta: RunMeta;
}

@doc("Input of every read operation: true gives the raw output (meta.format raw). Default: the compact output (docs/COMPACT.md).")
model ReadInput {
  raw?: boolean = false;
}

@doc("Success envelope of a read operation in the compact form (default): data is the compact value of the raw data, dict the repeated values (\"§<n>\"); meta.format is compact. expandCompact(data, dict) of src/compact.ts gives the raw data without the documented noise (docs/COMPACT.md).")
model OkCompact {
  ok: true;
  command: string;
  @doc("Compact value of the raw data (docs/COMPACT.md).") data: unknown;
  @doc("Repeated values: each occurrence in data is the string \"§<n>\".") dict?: Record<unknown>;
  meta: CompactRunMeta;
}

@doc("RunMeta of a compact read: format is compact.")
model CompactRunMeta {
  ...OmitProperties<RunMeta, "format">;
  format: "compact";
}

@error
@doc("Error envelope. Exit code 1 (2 for USAGE).")
model CliError {
  ok: false;
  command: string;
  error: {
    code: ErrorCode;
    message: string;
    @doc("Machine-readable evidence. No secrets, no URL queries.") details?: Record<unknown>;
  };
  meta?: RunMeta;
}

model UrlInput {
  url: FigmaUrl;
  @doc("Time limit for the editor to become ready, in seconds.") @minValue(1) timeoutSec?: int32 = 90;
}

@doc("Required for the write class.")
model WriteInput {
  @doc("Must be true: the caller states the intent to write.") write: true;
  @doc("Must equal figma.fileKey of the open file.") expectFileKey: FigmaKey;
  @doc("Short reason for the journal.") @minLength(3) label: string;
  @doc("Must be true for a work file of the user config (workFiles, and their canonical branches) and is refused for any other file (USAGE). A version is saved before the first write of each batch (label).")
  workFile?: boolean;
}

@doc("Gate class: two steps. Give exactly one of plan=true or confirm=<code from the plan>; with none or both the answer is CONFIRM_REQUIRED (both are optional in the schema because the body is shared; the rule is enforced by the server).")
model GateInput {
  plan?: boolean;
  @doc("One-time code from the plan step, bound to file, action and parameters, valid 15 minutes.") confirm?: string;
  @doc("Destructive gates only (x-figma-headless-cli-destructive: owner approval): the owner's words for this case, as given in the chat. The journal keeps them. Without them the confirm gives CONFIRM_REQUIRED and the code stays valid.")
  ownerWord?: string;
  expectFileKey: FigmaKey;
  @minLength(3) label: string;
  @doc("Must be true for a work file; refused for any other file (USAGE). On a work file every confirm needs ownerWord, also for a gate that is not destructive.")
  workFile?: boolean;
}

model JournalRef {
  @doc("Journal file (<journalDir>/<date>.jsonl, default <home>/journal/<date>.jsonl).") file: string;
  @doc("For a write: the version of the current batch, saved before the first write of this batch (file and label) in this daemon session; a new label saves a new version. For a gate confirm: the version saved just before this confirm (one for each confirm, also with the same label).") versionId?: string | null;
}

model WriteResult {
  @doc("Edit frames that the page sent to Figma's multiplayer server during the write (src/editgate.ts).") localChanges: int32;
  journal: JournalRef;
}

model SetValueItem {
  @doc("Variable id or name.") variable: string;
  @doc("Collection id or name (when the variable is given by name).") collection?: string;
  @doc("Mode id or name.") mode: string;
  @doc("Value: boolean, number, string, or color {r,g,b,a} with 0..1 channels.") value?: unknown;
  @doc("Alias target: variable id or name (instead of value).") `alias`?: string;
}

model RebindItem {
  nodeId: NodeId;
  @doc("Bindable field, for example width, cornerRadius, itemSpacing, opacity, fills, strokes.") field: string;
  @doc("Variable id or name.") variable: string;
  collection?: string;
}

model Problem {
  index: int32;
  reason: string;
}

model ChangeItem {
  @doc("Name of the item as the interface shows it.") name: string;
  @doc("Kind or group as the interface shows it.") kind?: string;
  @doc("Change as the interface shows it, for example Added, Edited, Removed.") change?: string;
}

@doc("Result of the plan step of a gate operation. Nothing was confirmed.")
model GatePlan {
  step: "plan";
  action: string;
  fileKey: FigmaKey;
  fileName: string;
  @doc("One-time code for the confirm step.") confirmCode: string;
  expiresAt: utcDateTime;
  @doc("What will happen, in words of the interface.") summary: string;
  items: ChangeItem[];
  counts?: Record<int32>;
  @doc("sha256 of the plan facts that the code is bound to: the change list and facts from the file (content digests through the Plugin API, publish status of each asset, REST version id). The confirm reads them again and refuses (CONFIRM_INVALID) if the hash differs.")
  bindHash?: string;
  @doc("PNG of the screen at the confirm control.") screenshot: string;
  fragile: boolean;
  notes: string[];
  journal: JournalRef;
  @doc("Checks of the result that can not run now (no REST token). The confirm then gives done: false with verify.status unverified.")
  unverified?: string[];
}

@doc("Result of the confirm step of a gate operation.")
model GateDone {
  step: "confirm";
  action: string;
  fileKey: FigmaKey;
  @doc("True only when the result was verified from the file after the click (not from the interface text); see verify and notes. False: the click was done but the result is not proved: read the file before any retry.")
  done: boolean;
  @doc("Facts of the result check (for example the digests or the assets that are not yet in the expected state).")
  verify?: Record<unknown>;
  @doc("Journal operation id of the confirm (same as in the journal lines).") opId?: string;
  @doc("PNG after the confirm. Absent if the screenshot failed (see notes); the confirm result stays valid.")
  screenshot?: string;
  fragile: boolean;
  notes: string[];
  journal: JournalRef;
}

model Page {
  id: NodeId;
  name: string;
}

model FileInfo {
  fileKey: FigmaKey;
  @doc("Set when the URL or the final URL names a branch.") branchKey?: FigmaKey;
  @doc("True when Figma shows the file as a branch.") isBranch: boolean;
  fileName: string;
  editorType: EditorType;
  @doc("ms from navigation start to editor ready; 0 when the daemon had the file open.") loadMs: int32;
  @doc("URL after redirects, without the query string.") finalUrl: FigmaUrl;
}

model VariableCollection {
  id: string;
  name: string;
  modes: { modeId: string; name: string }[];
  defaultModeId?: string;
  variableCount: int32;
  remote: boolean;
}

model Variable {
  id: string;
  name: string;
  resolvedType: "BOOLEAN" | "COLOR" | "FLOAT" | "STRING";
  collectionId: string;
  @doc("Mode id -> value or alias {type: VARIABLE_ALIAS, id}.") valuesByMode: Record<unknown>;
  scopes?: string[];
}

model NodeSummary {
  id: NodeId;
  name: string;
  type: string;
  parentId?: NodeId | null;
  @doc("Bound variables: field -> variable id (or list of ids).") boundVariables?: Record<unknown>;
  props?: Record<unknown>;
}

model TreeNode {
  id: NodeId;
  name: string;
  type: string;
  children?: TreeNode[];
}

model ComponentSummary {
  id: NodeId;
  name: string;
  type: "COMPONENT" | "COMPONENT_SET";
  key?: string;
  pageName?: string;
  variantCount?: int32;
}

@doc("A snapshot: the figdiff source of a scope of a file, kept in <tool home>/snapshots/<snapshotId>.json. figma_cli_diff and figma_cli_changelog take the id as a source.")
model SnapshotInfo {
  @pattern("^snap-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$") snapshotId: string;
  savedAt: utcDateTime;
  @doc("figma.fileKey of the page (the branch key in a branch).") fileKey: string;
  fileName: string;
  @doc("Bare URL of the file or branch.") url: string;
  @doc("The version that version.save saved just before the snapshot; null for snapshot.save.") versionId: string | null;
  @doc("ids: the scope as given (page or node ids; the current page for []); a diff is limited to their subtrees. pageIds: the pages read, in document order. nodeIds: the ids that are nodes.") scope: {
    ids: string[];
    pageIds: string[];
    nodeIds: string[];
  };
}

model VersionEntry {
  @doc("The REST version id. Only with a REST token (the list then comes from the REST API); the panel shows no ids.") id?: string;
  @doc("The title of the version. Empty for an unnamed version of the REST list.") label: string;
  description?: string;
  @doc("Panel only: as the interface shows it, for example '2 hours ago'.") when?: string;
  @doc("REST only: the time of the version (ISO 8601).") createdAt?: string;
}

model LibraryInfo {
  name: string;
  @doc("Remote variables of this library used in the file (bound to nodes or aliased by local variables).") variablesUsed?: int32;
  @doc("Updates waiting for this file, as the interface shows them.") updates?: int32;
}

model SessionTab {
  fileKey: FigmaKey;
  fileName: string;
  openedAt: utcDateTime;
  lastUsedAt: utcDateTime;
  queued: int32;
}

// ---------- auth ----------

@doc("Input of auth.login (all fields optional; no body is the same as {}).")
model AuthLoginInput {
  ...ReadInput;
  @doc("Time limit for the login, in seconds.") @minValue(1) timeoutSec?: int32 = 300;
}

@tag("auth")
@route("/auth")
namespace Auth {
  @doc("CLI only (not in the daemon): opens a VISIBLE Chrome window at https://www.figma.com/login with the profile and waits until the owner is logged in. Stops the daemon first (one browser per profile).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-daemon", false)
  @summary("Sign in to Figma in a Chrome window.")
  @operationId("auth.login")
  @route("/login")
  @post
  op login(@body body?: AuthLoginInput): Ok<{
    loggedIn: true;
    waitedMs: int32;
  }> | OkCompact | CliError;

  @doc("Says if the saved profile is logged in. Output has no e-mail. The body is optional: no body is the same as {}.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Check whether the saved profile is signed in.")
  @operationId("auth.status")
  @route("/status")
  @post
  op status(@body body?: ReadInput): Ok<{
    loggedIn: boolean;
    @doc("Figma user handle if the interface shows it. Never an e-mail.") handle?: string;
    @doc("Path of the page after redirects, for example /files/recent or /login.") finalPath: string;
    @doc("Tool home of the daemon (the profile is in <toolHome>/profile).") toolHome: string;
    @doc("Real path of the user config file; null when the defaults apply.") configFile: string | null;
  }> | OkCompact | CliError;
}

// ---------- session ----------

@tag("session")
@route("/session")
namespace Session {
  @doc("State of the daemon: open files, memory, idle time.")
  @extension("x-figma-headless-cli-class", OperationClass.session)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Show the state of the daemon.")
  @operationId("session.status")
  @route("/status")
  @post
  op status(): Ok<{
    running: boolean;
    pid?: int32;
    startedAt?: utcDateTime;
    idleStopSec?: int32;
    tabs: SessionTab[];
    @doc("Resident memory of the browser process tree in MiB.") rssMiB?: float64;
    @doc("Where the REST data comes from: token (FIGMA_ACCESS_TOKEN), page (no token), none (restMode token without a token).")
    restSource?: "token" | "page" | "none";
  }> | CliError;

  @doc("Stops the daemon and its browser.")
  @extension("x-figma-headless-cli-class", OperationClass.session)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Stop the daemon and its browser.")
  @operationId("session.stop")
  @route("/stop")
  @post
  op stop(): Ok<{ stopped: boolean }> | CliError;
}

// ---------- file ----------

@tag("file")
@route("/file")
namespace File {
  @doc("Opens the file in the daemon (one tab per file) and waits until the editor is ready.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Open a file and wait for the editor.")
  @operationId("file.open")
  @route("/open")
  @post
  op open(...ReadInput, ...UrlInput): Ok<FileInfo> | OkCompact | CliError;

  @doc("File facts through the Plugin API.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Read the facts of a file.")
  @operationId("file.info")
  @route("/info")
  @post
  op info(...ReadInput, ...UrlInput): Ok<FileInfo & { pageCount: int32; pageFileKey: string }> | OkCompact | CliError;

  @doc("List of pages.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("List the pages of a file.")
  @operationId("file.pages")
  @route("/pages")
  @post
  op pages(...ReadInput, ...UrlInput): Ok<{ pages: Page[] }> | OkCompact | CliError;

  @doc("Reloads the tab of the file in the daemon (fresh state from the server).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Reload a file from the server.")
  @operationId("file.reload")
  @route("/reload")
  @post
  op reload(...ReadInput, ...UrlInput): Ok<FileInfo> | OkCompact | CliError;

  @doc("Creates a new design file through the interface and renames it. Drafts: only the names of the config field draftsFileNames. The test folder of the config (testFolder): names that match testFileNamePattern (created in Drafts, moved, the folder proved by REST or the editor sidebar). editorType figjam and slides give NOT_SUPPORTED before any page load: figma-headless-cli covers Figma Design files only. restMode token without FIGMA_ACCESS_TOKEN gives NEEDS_TOKEN, and a REST error of the metadata check on a permitted file of the config gives USAGE, before any page load. With blockWorkFiles true it gives USAGE before any page load (a file card opens its file before the key is known). Returns the existing file if the place already has one with the name.")
  @extension("x-figma-headless-cli-class", OperationClass.write)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Create a design file.")
  @operationId("file.create")
  @route("/create")
  @post
  op create(name: string, @minLength(3) label: string, write: true, editorType?: "design" | "figjam" | "slides" = "design"): Ok<{
    created: boolean;
    fileKey: FigmaKey;
    fileName: string;
    url: FigmaUrl;
    fragile: boolean;
    notes: string[];
  }> | CliError;
}

// ---------- plugin ----------

@tag("plugin")
@route("/plugin")
namespace Plugin {
  @doc("Runs a Plugin API script (body of an async function, `figma` in scope, `return` JSON). class read: membrane + edit gate; the tab closes after the read. READ_VIOLATION has two outcomes: details.undone true = edit frames or REST writes were held and dropped, nothing was sent; details.undone false with details.sentMultiplayer > 0 = frames went out around the guard: nothing is undone automatically, check the file and restore a version. class write: needs WriteInput fields; the write membrane refuses destructive remove() (DESTRUCTIVE_REJECTED in the script error).")
  @extension("x-figma-headless-cli-class", "by-flag")
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Run a Plugin API script.")
  @operationId("plugin.eval")
  @route("/eval")
  @post
  op eval(
    ...UrlInput,
    @doc("JavaScript: body of an async function.") code: string,
    class?: "read" | "write" = "read",
    write?: boolean,
    expectFileKey?: FigmaKey,
    label?: string,
    @doc("class write on a work file: must be true.") workFile?: boolean,
  ): Ok<{
    reachedVia: "main-world" | "frame";
    frameUrl?: string;
    result: unknown;
    evalMs: int32;
    class: "read" | "write";
    @doc("Edit frames sent to the multiplayer server during the script; always 0 for class read.") localChanges: int32;
    journal?: JournalRef;
  }> | CliError;
}

// ---------- variables ----------

@tag("variables")
@route("/variables")
namespace Variables {
  @doc("Local variable collections.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("List the local variable collections.")
  @operationId("variables.collections")
  @route("/collections")
  @post
  op collections(...ReadInput, ...UrlInput): Ok<{ collections: VariableCollection[] }> | OkCompact | CliError;

  @doc("Local variables, optionally of one collection (id or name).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("List the local variables.")
  @operationId("variables.list")
  @route("/list")
  @post
  op list(...ReadInput, ...UrlInput, collection?: string, @minValue(1) limit?: int32 = 10000): Ok<{
    variables: Variable[];
    total: int32;
  }> | OkCompact | CliError;

  @doc("One variable by id or by name (with collection when the name is not unique).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Read one variable.")
  @operationId("variables.get")
  @route("/get")
  @post
  op get(...ReadInput, ...UrlInput, idOrName: string, collection?: string): Ok<Variable> | OkCompact | CliError;

  @doc("Batch: sets values of local variables. Idempotent; reads back each value.")
  @extension("x-figma-headless-cli-class", OperationClass.write)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Set the values of variables.")
  @operationId("variables.setValues")
  @route("/set-values")
  @post
  op setValues(
    ...UrlInput,
    ...WriteInput,
    @doc("Each item: variable (id or name), collection (when by name), mode (id or name), and value or alias.")
    items: SetValueItem[],
  ): Ok<WriteResult & {
    written: int32;
    already: int32;
    conflict: int32;
    failed: int32;
    @doc("Up to 50 problems: index and reason.") problems: Problem[];
  }> | CliError;
}

// ---------- nodes ----------

@tag("nodes")
@route("/nodes")
namespace Nodes {
  @doc("Nodes by id.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Read nodes by id.")
  @operationId("nodes.get")
  @route("/get")
  @post
  op get(...ReadInput, ...UrlInput, ids: NodeId[]): Ok<{ nodes: NodeSummary[]; missing: NodeId[] }> | OkCompact | CliError;

  @doc("Nodes by name (substring) and type, on all pages or one page.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Find nodes by name and type.")
  @operationId("nodes.find")
  @route("/find")
  @post
  op find(...ReadInput, ...UrlInput, name?: string, type?: string, pageName?: string, @minValue(1) limit?: int32 = 100): Ok<{
    nodes: NodeSummary[];
    truncated: boolean;
  }> | OkCompact | CliError;

  @doc("Tree under a node (or a page) to a depth.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Read the tree under a node.")
  @operationId("nodes.tree")
  @route("/tree")
  @post
  op tree(...ReadInput, ...UrlInput, rootId?: NodeId, @minValue(0) depth?: int32 = 2): Ok<{ root: TreeNode; nodeCount: int32 }> | OkCompact | CliError;

  @doc("Batch: binds a node field to a variable (setBoundVariable; fills/strokes through the paint helper).")
  @extension("x-figma-headless-cli-class", OperationClass.write)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Bind node fields to variables.")
  @operationId("nodes.rebind")
  @route("/rebind")
  @post
  op rebind(
    ...UrlInput,
    ...WriteInput,
    items: RebindItem[],
  ): Ok<WriteResult & {
    written: int32;
    already: int32;
    failed: int32;
    problems: Problem[];
  }> | CliError;
}

// ---------- bindings ----------

@doc("Kind of a variable binding that the Figma UI does not show or that points to a dead target.")
enum BindingKind {
  missingVariable: "missing-variable",
  remoteNotEnabled: "remote-not-enabled",
  oldCollection: "old-collection",
  invisiblePaint: "invisible-paint",
  invisibleEffect: "invisible-effect",
  noVisibleStroke: "no-visible-stroke",
  inactiveLayout: "inactive-layout",
  hiddenLayer: "hidden-layer",
}

@doc("Kind that bindings.clean unbinds (src/bindings.ts CLEANABLE_KINDS). bindings.audit also reports remote-not-enabled and old-collection; bindings.clean does not remove them.")
enum CleanBindingKind {
  missingVariable: "missing-variable",
  invisiblePaint: "invisible-paint",
  invisibleEffect: "invisible-effect",
  noVisibleStroke: "no-visible-stroke",
  inactiveLayout: "inactive-layout",
  hiddenLayer: "hidden-layer",
}

model BindingFinding {
  nodeId: NodeId;
  nodeName: string;
  nodeType: string;
  page: string;
  @doc("fills, strokes, effects, textRangeFills, componentProperties, layoutGrids, or a node field such as paddingLeft.") field: string;
  @doc("Index in fills, strokes or effects; for textRangeFills the index of the styled text segment (getStyledTextSegments).") index?: int32;
  @doc("Effect field (color, radius, spread, offsetX, offsetY) or component property name.") sub?: string;
  variableId: string;
  variableName?: string;
  collection?: string;
  kinds: BindingKind[];
  @doc("own: not inside an instance; in-instance: inherited from the main component; in-instance-override: a direct override.")
  location: "own" | "in-instance" | "in-instance-override";
  @doc("Paint type for fills and strokes; only SOLID paints are cleaned.") paintType?: string;
  @doc("True when the fills or strokes list of the paint also holds a PATTERN paint; bindings.clean leaves such a list alone.")
  paintListHasPattern?: boolean;
}

model CleanItem {
  nodeId: NodeId;
  field: string;
  index?: int32;
  sub?: string;
  variableId: string;
  kinds: BindingKind[];
}

@doc("Scope of a bindings scan: one page (pageName; USAGE when two pages have that name), one subtree (rootId; a page id is a root), or all pages. pageName and rootId together give USAGE.")
model BindingScope {
  pageName?: string;
  rootId?: NodeId;
  @doc("Names, keys or ids of the current collections; a binding to another collection gets the kind old-collection.") currentCollections?: string[];
  @doc("Time budget of the scan in seconds (at most 100: a script stops after 120 s); over it the answer has timedOut true.") @minValue(1) @maxValue(100) budgetSec?: int32 = 90;
}

@tag("bindings")
@route("/bindings")
namespace Bindings {
  @doc("Variable bindings that the Figma UI does not show or that point to a dead target: invisible paints and effects, stroke weights without a visible stroke, layout fields that the layout mode does not use, hidden layers, missing variables, remote variables of a library that the file does not enable, variables of other than the current collections. Each finding has its location (own, in-instance, in-instance-override). Read only.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Find hidden and broken variable bindings.")
  @operationId("bindings.audit")
  @route("/audit")
  @post
  op audit(...ReadInput, 
    ...UrlInput,
    ...BindingScope,
    @doc("Only these kinds; default all.") kinds?: BindingKind[],
    @doc("At most this many findings in the answer; counts are complete.") @minValue(1) limit?: int32 = 5000,
  ): Ok<{
    findings: BindingFinding[];
    @doc("Number of findings per kind, and per location as location:<name>.") counts: Record<int32>;
    @doc("Bindings read.") bindings: int32;
    nodes: int32;
    pages: string[];
    @doc("Ids of the scanned pages, in the order of pages (null when the root is not on a page).") pageIds: (string | null)[];
    truncated: boolean;
    timedOut: boolean;
    notes: string[];
  }> | OkCompact | CliError;

  @doc("Removes variable bindings of the selected kinds (supported: missing-variable, invisible-paint, invisible-effect, no-visible-stroke, inactive-layout, hidden-layer; default: all but hidden-layer; remote-not-enabled and old-collection are not removed) on nodes that are not inside an instance; the current raw value stays. Without write: a dry run that returns the plan (items) and its planHash. With write (and the WriteInput fields, pageName or rootId, and planHash of the dry run): the plan is read again; another hash gives CONFIRM_INVALID and nothing is written; else a version is saved before the first write of the batch and each item is checked against its variable id before the unbind.")
  @extension("x-figma-headless-cli-class", "by-flag")
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Remove hidden or dead variable bindings of the supported kinds.")
  @operationId("bindings.clean")
  @route("/clean")
  @post
  op clean(
    ...UrlInput,
    ...BindingScope,
    kinds?: CleanBindingKind[],
    write?: boolean,
    expectFileKey?: FigmaKey,
    label?: string,
    workFile?: boolean,
    @doc("planHash of the dry run; required with write.") planHash?: string,
  ): Ok<{
    dryRun: boolean;
    kinds: CleanBindingKind[];
    planHash: string;
    items: CleanItem[];
    @doc("Findings not in the plan, per reason.") skipped: Record<int32>;
    nodes: int32;
    notes: string[];
    unbound?: int32;
    @doc("Node fields that had no binding any more. A fill, stroke or effect item without its binding is a failure (the list can have changed its order since the plan): run the dry-run again.")
    already?: int32;
    failed?: int32;
    problems?: Problem[];
    localChanges?: int32;
    journal?: JournalRef;
  }> | CliError;
}

// ---------- components ----------

@tag("components")
@route("/components")
namespace Components {
  @doc("Local components and component sets.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("List the local components.")
  @operationId("components.list")
  @route("/list")
  @post
  op list(...ReadInput, ...UrlInput, name?: string, @minValue(1) limit?: int32 = 1000): Ok<{
    components: ComponentSummary[];
    truncated: boolean;
  }> | OkCompact | CliError;

  @doc("One component or set by id, with its property definitions.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Read one component and its properties.")
  @operationId("components.get")
  @route("/get")
  @post
  op get(...ReadInput, ...UrlInput, id: NodeId): Ok<ComponentSummary & { properties: Record<unknown>; variants?: string[] }> | OkCompact | CliError;
}

// ---------- snapshot ----------

@tag("snapshot")
@doc("Saves a snapshot: exports the pages that hold the scope ids (exportAsync JSON_REST_V1, read class) and keeps them in the tool home. Default scope: the current page. A ?version-id= page shows the live document, so a snapshot is the way to keep a 'before'.")
@extension("x-figma-headless-cli-class", OperationClass.read)
@extension("x-figma-headless-cli-implemented", true)
@summary("Save a snapshot of pages for a later diff.")
@operationId("snapshot.save")
@route("/snapshot/save")
@post
op snapshotSave(...ReadInput, ...UrlInput, @doc("Page or node ids (CLI --ids). Default: the current page.") ids?: NodeId[]): Ok<SnapshotInfo> | OkCompact | CliError;

// ---------- screenshot ----------

@tag("screenshot")
@doc("PNG. With nodeId: exportAsync of the node in the page at a scale. Without nodeId: the viewport of the page (page=true).")
@extension("x-figma-headless-cli-class", OperationClass.read)
@extension("x-figma-headless-cli-implemented", true)
@summary("Export a node as PNG, or capture the visible area of the editor.")
@operationId("screenshot")
@route("/screenshot")
@post
op screenshot(...ReadInput, 
  ...UrlInput,
  @doc("Output PNG path. Default: <tool home>/shots/<key>-<time>.png.") out?: string,
  nodeId?: NodeId,
  @minValue(0.1) @maxValue(4) scale?: float64 = 1,
  page?: boolean,
): Ok<{
  path: string;
  bytes: int32;
  widthPx: int32;
  heightPx: int32;
  via: "exportAsync" | "viewport";
  file: FileInfo;
}> | OkCompact | CliError;

// ---------- branch ----------

@tag("branch")
@route("/branch")
namespace Branch {
  @doc("Branches of a file, from the 'Branches' dialog (button '<n> branches'). Opening the dialog is read only.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("List the branches of a file.")
  @operationId("branch.list")
  @route("/list")
  @post
  op list(...ReadInput, ...UrlInput): Ok<{
    branches: { name: string; detail?: string }[];
    fragile: boolean;
    notes: string[];
  }> | OkCompact | CliError;

  @doc("Reads the 'Branch review' screen: what changed against the main file. Never clicks an action.")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Read the changes of a branch.")
  @operationId("branch.changes")
  @route("/changes")
  @post
  op changes(...ReadInput, ...UrlInput): Ok<{
    file: FileInfo;
    listAvailable: boolean;
    items: ChangeItem[];
    screenshot: string;
    fragile: boolean;
    notes: string[];
  }> | OkCompact | CliError;

  @doc("Creates a branch of the file through the interface (development: only the scratch file).")
  @extension("x-figma-headless-cli-class", OperationClass.write)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Create a branch.")
  @operationId("branch.create")
  @route("/create")
  @post
  op create(...UrlInput, ...WriteInput, name: string): Ok<{
    branchKey: FigmaKey;
    url: FigmaUrl;
    fragile: boolean;
    notes: string[];
    journal: JournalRef;
  }> | CliError;

  @doc("Merges the branch into the main file (Figma archives the branch: destructive, ownerWord). Open the branch URL. Plan: content digests of the branch and of the main file (Plugin API), the review list and conflicts; not possible with conflicts, an update prompt, or equal digests. Confirm: same facts again, a version of the main file, 'Merge branch' (and a later second 'Merge' dialog), then done only when the main file has the digest of the branch and the branch is no longer active. With a token (restMode auto with FIGMA_ACCESS_TOKEN, or token): REST no longer lists the branch as active. Without a token (restMode no-token, or auto without FIGMA_ACCESS_TOKEN): the 'Branches' dialog of the main file no longer lists the branch name; if the plan did not list it exactly once, the result is unverified (done false). restMode token without FIGMA_ACCESS_TOKEN gives NEEDS_TOKEN. See docs/NO-TOKEN.md.")
  @extension("x-figma-headless-cli-class", OperationClass.gate)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @extension("x-figma-headless-cli-destructive", true)
  @summary("Merge a branch into the main file.")
  @operationId("branch.merge")
  @route("/merge")
  @post
  op merge(...UrlInput, ...GateInput): Ok<GatePlan | GateDone> | CliError;
}

// ---------- library ----------

@tag("library")
@route("/library")
namespace Library {
  @doc("Libraries that the file uses (Plugin API) and whether updates wait (interface button).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Show the libraries of a file and waiting updates.")
  @operationId("library.status")
  @route("/status")
  @post
  op status(...ReadInput, ...UrlInput): Ok<{
    @doc("Variable libraries that the file uses (Plugin API: teamLibrary + remote variables).") libraries: LibraryInfo[];
    @doc("Instances whose main component is remote. The Plugin API does not name their library.") remoteComponentInstances: int32;
    @doc("From the interface: the button 'Review library updates' (no Plugin API for library updates).") updatesAvailable?: boolean;
    @doc("True when nodes were not all scanned (limit).") truncated: boolean;
    fragile: boolean;
    notes: string[];
  }> | OkCompact | CliError;

  @doc("Publishes the library of the file. With a token (restMode auto with FIGMA_ACCESS_TOKEN, or token): published components and styles that are no longer in the file are items with change 'removed'; verify: no longer listed by REST. In both modes (with a token and without a token) the plan also holds the full text of the publish dialog (its change list, also deleted assets; a deleted published variable is only there, also with a token), the confirm needs ownerWord (destructive: a removal of published assets can not be excluded), except with the config setting unattendedPublish (or FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH) on a file that is not a work file: then the plan code alone confirms (docs/configuration.md), and the result also needs the publish dialog opened again without changes, else done false (verify.status unverified when the dialog is not readable). restMode token without FIGMA_ACCESS_TOKEN gives NEEDS_TOKEN. See docs/NO-TOKEN.md. Plan: each local component, component set, style, variable collection and variable with its publish status (Plugin API getPublishStatusAsync) and content digest; items = the assets with status UNPUBLISHED or CHANGED that are not hidden. Confirm: same assets again (any difference: CONFIRM_INVALID), a version, 'Publish', then done only when each planned asset has the status CURRENT.")
  @extension("x-figma-headless-cli-class", OperationClass.gate)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @extension("x-figma-headless-cli-destructive", true)
  @summary("Publish the library of a file.")
  @operationId("library.publish")
  @route("/publish")
  @post
  op publish(...UrlInput, ...GateInput, description?: string): Ok<GatePlan | GateDone> | CliError;

  @doc("Unpublishes the library of the file (destructive, ownerWord). With a token (restMode auto with FIGMA_ACCESS_TOKEN, or token): published components and styles that are no longer in the file are items too, and REST must list none of the published keys after the click. Without a token (restMode no-token, or auto without FIGMA_ACCESS_TOKEN): the items are the published local assets; published assets that are deleted in the file are only in the REST list, so the result is always unverified (done false, after the check of the local assets); a file with no published local asset gives NEEDS_TOKEN at the plan. restMode token without FIGMA_ACCESS_TOKEN gives NEEDS_TOKEN. See docs/NO-TOKEN.md. Plan: all local assets with publish status and digest (items = the published ones); the interface path Assets > Libraries > This file > the file card > 'Unpublish' (opener) > dialog 'Remove from library?'. Confirm: same assets again, a version, 'Remove', then done only when each asset that was published has the status UNPUBLISHED.")
  @extension("x-figma-headless-cli-class", OperationClass.gate)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @extension("x-figma-headless-cli-destructive", true)
  @summary("Unpublish the library of a file.")
  @operationId("library.unpublish")
  @route("/unpublish")
  @post
  op unpublish(...UrlInput, ...GateInput): Ok<GatePlan | GateDone> | CliError;

  @doc("Accepts all waiting library updates in the file. Needs FIGMA_ACCESS_TOKEN and restMode auto or token: without a token, and in restMode no-token also with a token, the plan gives NEEDS_TOKEN (only the REST publish time binds the plan to one library revision). Plan: the update list ('Review library updates', with 'Show updates for all pages' on), the remote assets of the file with digests, the REST publish time of each remote component and style, the file digest; not possible when an item names no remote asset or two components or styles. Confirm: same facts again (also after the version save), 'Update all', then done only when each remote asset that an item names is still in the file and changed.")
  @extension("x-figma-headless-cli-class", OperationClass.gate)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Accept all waiting library updates.")
  @operationId("library.acceptUpdates")
  @route("/accept-updates")
  @post
  op acceptUpdates(...UrlInput, ...GateInput): Ok<GatePlan | GateDone> | CliError;
}

// ---------- version ----------

@tag("version")
@route("/version")
namespace Version {
  @doc("Version history: with a REST token the REST list (version ids); without a token, or when REST fails, the interface panel ('Show version history', no ids).")
  @extension("x-figma-headless-cli-class", OperationClass.read)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("List the versions of a file.")
  @operationId("version.list")
  @route("/list")
  @post
  op list(...ReadInput, ...UrlInput, @minValue(1) limit?: int32 = 50): Ok<{
    versions: VersionEntry[];
    fragile: boolean;
    notes: string[];
  }> | OkCompact | CliError;

  @doc("Saves a named version (figma.saveVersionHistoryAsync).")
  @extension("x-figma-headless-cli-class", OperationClass.write)
  @extension("x-figma-headless-cli-implemented", true)
  @summary("Save a named version.")
  @operationId("version.save")
  @route("/save")
  @post
  op save(
    ...UrlInput,
    ...WriteInput,
    title: string,
    description?: string,
    @doc("Also save a snapshot of this scope right after the version (page or node ids; [] = the current page; CLI --snapshot page|<ids>).") snapshot?: NodeId[],
  ): Ok<{
    versionId: string;
    journal: JournalRef;
    snapshot?: SnapshotInfo;
  }> | CliError;

  @doc("Restores a version. With a token (restMode auto with FIGMA_ACCESS_TOKEN, or token): Plan: exactly one version with the label in the full REST version list (its id) and in the panel; the REST document digest of that version. Confirm: same id, row and digest again, a version, 'Restore this version', then done only when the REST document of the file equals the document of the version and, when figma-headless-cli journaled a variable digest for that version, the local variables equal it (verify.variables: proved, differs, or 'not compared' for a version that figma-headless-cli did not save) and, when journaled, the variable ids too (verify.variableIds). The plan also binds the current file state (REST and Plugin API digests, and the digest of the variables with ids). Without a token (restMode no-token, or auto without FIGMA_ACCESS_TOKEN): the version is the one panel row with the exact title. When the journal of figma-headless-cli has exactly one version id with this exact title for the target file (version saves of this file only), the row must also show the editor of this profile and a time that fits that save (else GATE_REJECTED at the plan, CONFIRM_INVALID at the confirm, before the click). The result is verified only when that journal line also has a document digest (written when figma-headless-cli saved the version without a token) in digest format 3 or in format 2 of earlier builds; else done is false (unverified). A format 2 digest can differ from format 3 when the file has same-name collections, variables or styles: there a result that does not match is unverified (done false), also after an exact restore. With no such version id, or more than one, there is no identity guard: the restore runs on the title match only, and the result is unverified (done false). restMode token without FIGMA_ACCESS_TOKEN gives NEEDS_TOKEN. See docs/NO-TOKEN.md.")
  @extension("x-figma-headless-cli-class", OperationClass.gate)
  @extension("x-figma-headless-cli-implemented", true)
  @extension("x-figma-headless-cli-fragile", true)
  @summary("Restore a version.")
  @operationId("version.restore")
  @route("/restore")
  @post
  op restore(...UrlInput, ...GateInput, @doc("Exact label of the version. The label must name exactly one version in the REST version list and in the panel; an ambiguous label is refused.") version: string): Ok<
    GatePlan | GateDone
  > | CliError;
}
