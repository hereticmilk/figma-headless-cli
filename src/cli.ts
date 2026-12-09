// figma-headless-cli: drives Figma in headless Chrome through a local daemon. Contract: spec/main.tsp (spec/openapi.yaml).
// Usage: figma-headless-cli <group> <command> [url] [args] [flags]   (figma-headless-cli help lists the commands)
//   figma-headless-cli serve [--idle <s>]   starts the daemon in the foreground (the CLI starts it on demand)
//   figma-headless-cli auth login           opens a visible window for the one-time login (stops the daemon first)
// Output: one JSON envelope on stdout (Ok or CliError). Exit 0 ok, 1 typed error, 2 usage error.
// Side effects: profile, daemon file (token, 0600), shots in the state root of the config (src/config.ts; default
//   ~/.figma-headless-cli); write and gate commands change Figma files (only the write targets of the config) and append
//   to the journal (config "journalDir").
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Session } from "./browser.ts";
import { alive, callDaemon, callTimeoutMs, runningDaemon, post } from "./client.ts";
import { daemonFile, readDaemonFile } from "./daemon-file.ts";
import { CliFailure } from "./errors.ts";
import { OP_META as OPS, type OpMeta as OpDef } from "./optable.ts";
import { errorEnvelope, exitCode, okEnvelope, type ErrorEnvelope, type OkEnvelope } from "./output.ts";
import { profileDir } from "./paths.ts";
import { parseFigmaFileUrl } from "./url.ts";
import { localRefusal } from "../compat/src/refusals.ts";

/** Extra positional arguments after the URL, per command: input field names in order. */
const POSITIONAL: Record<string, string[]> = {
  "variables.get": ["idOrName"],
  "components.get": ["id"],
  "nodes.get": ["ids*"],
  "version.restore": ["version"],
  "file.create": ["name"],
  "branch.create": ["name"],
};

/** CLI command words -> operation id (camelCase ids have a dashed word). */
function opIdFromWords(a: string, b: string | undefined): string | undefined {
  const ids = new Set(OPS.map((o) => o.id));
  if (ids.has(a)) return a;
  if (b === undefined) return undefined;
  const camel = b.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
  for (const id of [`${a}.${b}`, `${a}.${camel}`]) if (ids.has(id)) return id;
  return undefined;
}

export interface Parsed {
  op: OpDef;
  body: Record<string, unknown>;
}

const FLAGS = {
  timeout: { type: "string" },
  out: { type: "string" },
  code: { type: "string" },
  "code-file": { type: "string" },
  class: { type: "string" },
  write: { type: "boolean" },
  "work-file": { type: "boolean" },
  "expect-file-key": { type: "string" },
  label: { type: "string" },
  plan: { type: "boolean" },
  confirm: { type: "string" },
  "owner-word": { type: "string" },
  kinds: { type: "string" },
  "current-collections": { type: "string" },
  "plan-hash": { type: "string" },
  snapshot: { type: "string" },
  budget: { type: "string" },
  node: { type: "string" },
  scale: { type: "string" },
  page: { type: "boolean" },
  name: { type: "string" },
  type: { type: "string" },
  "page-name": { type: "string" },
  limit: { type: "string" },
  collection: { type: "string" },
  depth: { type: "string" },
  root: { type: "string" },
  items: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  version: { type: "string" },
  ids: { type: "string" },
  idle: { type: "string" },
  input: { type: "string" },
  "no-wait": { type: "boolean" },
  caller: { type: "string" },
  "editor-type": { type: "string" },
  raw: { type: "boolean" },
} as const;

function int(v: string, flag: string, min: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new CliFailure("USAGE", `--${flag} must be a number >= ${min}.`);
  return n;
}

/**
 * Parses argv (without node and script) into an operation and its request body. Guards run before the daemon.
 * --raw: raw: true.
 */
export function parseCli(argv: string[]): Parsed {
  const p = parseCliBody(argv);
  if (!argv.includes("--raw")) return p;
  if (p.op.cls !== "read")
    throw new CliFailure("USAGE", `--raw is a flag of read operations only (${p.op.id} is ${p.op.cls}).`);
  return { op: p.op, body: { ...p.body, raw: true } };
}

function parseCliBody(argv: string[]): Parsed {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: FLAGS }));
  } catch (e) {
    throw new CliFailure("USAGE", e instanceof Error ? e.message : String(e));
  }
  const [a, b, ...rest] = positionals;
  if (a === undefined)
    throw new CliFailure("USAGE", "Usage: figma-headless-cli <group> <command> [url] [args] [flags]");
  if (typeof values["caller"] === "string") process.env["FIGMA_HEADLESS_CLI_CALLER"] = values["caller"];
  if (values["no-wait"] === true) process.env["FIGMA_HEADLESS_CLI_NO_WAIT"] = "1";
  // Generic form: figma-headless-cli call <op-id> --input <json|@file>: the same input as over HTTP (and MCP).
  if (a === "call") {
    // The generic form reads only these flags; another flag would be ignored silently.
    const extra = Object.keys(values).filter((k) => !["input", "raw", "caller", "no-wait"].includes(k));
    if (extra.length > 0)
      throw new CliFailure(
        "USAGE",
        `figma-headless-cli call takes its input in --input only: ${extra.map((k) => `--${k}`).join(", ")} is not read.`,
      );
    const op = OPS.find((o) => o.id === b);
    if (op === undefined)
      throw new CliFailure("USAGE", "figma-headless-cli call <op-id> --input <json|@file>: unknown op id.");
    if (!op.implemented) throw new CliFailure("NOT_IMPLEMENTED", `${op.id} is not implemented.`);
    if (rest.length > 0) throw new CliFailure("USAGE", `${rest.length} unexpected argument(s).`);
    const raw = typeof values["input"] === "string" ? values["input"] : "{}";
    let body: unknown;
    try {
      body = JSON.parse(raw.startsWith("@") ? fs.readFileSync(raw.slice(1), "utf8") : raw);
    } catch {
      throw new CliFailure("USAGE", "--input must be JSON or @<file with JSON>.");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      throw new CliFailure("USAGE", "--input must be a JSON object.");
    const b2 = body as Record<string, unknown>;
    if (op.needsUrl) {
      if (typeof b2["url"] !== "string") throw new CliFailure("USAGE", `${op.id} needs "url" in --input.`);
      parseFigmaFileUrl(b2["url"]);
    }
    return { op, body: b2 };
  }
  const id = opIdFromWords(a, b);
  if (id === undefined) {
    // Echo only plain words: user input can hold a secret (a URL with a query).
    const words = [a, b].filter((x): x is string => x !== undefined && /^[a-z-]{1,20}$/.test(x));
    throw new CliFailure("USAGE", `Unknown command${words.length > 0 ? `: ${words.join(" ")}` : ""}.`);
  }
  const op = OPS.find((o) => o.id === id) as OpDef;
  const args = id === a ? [b, ...rest].filter((x): x is string => x !== undefined) : rest;
  if (!op.implemented) throw new CliFailure("NOT_IMPLEMENTED", `${op.id} is not implemented.`);
  const body: Record<string, unknown> = {};
  if (op.needsUrl) {
    const u = args.shift();
    if (u === undefined) throw new CliFailure("USAGE", `${op.id} needs a URL.`);
    parseFigmaFileUrl(u);
    body["url"] = u;
  }
  for (const field of POSITIONAL[op.id] ?? []) {
    if (field.endsWith("*")) {
      if (args.length > 0) body[field.slice(0, -1)] = args.splice(0);
    } else if (args.length > 0) body[field] = args.shift();
  }
  if (args.length > 0) throw new CliFailure("USAGE", `${args.length} unexpected argument(s).`);
  const v = values;
  const s = (k: string): string | undefined => (typeof v[k] === "string" ? v[k] : undefined);
  if (s("timeout") !== undefined) body["timeoutSec"] = int(s("timeout") ?? "", "timeout", 1);
  if (s("out") !== undefined) body["out"] = s("out");
  if (s("code-file") !== undefined) body["code"] = fs.readFileSync(s("code-file") ?? "", "utf8");
  if (s("code") !== undefined) body["code"] = s("code");
  if (s("class") !== undefined) {
    if (s("class") !== "read" && s("class") !== "write")
      throw new CliFailure("USAGE", "--class must be read or write.");
    body["class"] = s("class");
  }
  if (v["write"] === true) body["write"] = true;
  if (v["work-file"] === true) body["workFile"] = true;
  if (s("expect-file-key") !== undefined) body["expectFileKey"] = s("expect-file-key");
  if (s("label") !== undefined) body["label"] = s("label");
  if (v["plan"] === true) body["plan"] = true;
  if (s("confirm") !== undefined) body["confirm"] = s("confirm");
  if (s("owner-word") !== undefined) body["ownerWord"] = s("owner-word");
  if (s("kinds") !== undefined) body["kinds"] = (s("kinds") ?? "").split(",").map((x) => x.trim());
  if (s("current-collections") !== undefined)
    body["currentCollections"] = (s("current-collections") ?? "").split(",").map((x) => x.trim());
  if (s("plan-hash") !== undefined) body["planHash"] = s("plan-hash");
  if (s("budget") !== undefined) body["budgetSec"] = int(s("budget") ?? "", "budget", 1);
  if (s("node") !== undefined) body["nodeId"] = (s("node") ?? "").replace("-", ":");
  if (s("scale") !== undefined) body["scale"] = int(s("scale") ?? "", "scale", 0.1);
  if (v["page"] === true) body["page"] = true;
  if (s("name") !== undefined) body["name"] = s("name");
  if (s("type") !== undefined) body["type"] = s("type");
  if (s("page-name") !== undefined) body["pageName"] = s("page-name");
  if (s("limit") !== undefined) body["limit"] = int(s("limit") ?? "", "limit", 1);
  if (s("collection") !== undefined) body["collection"] = s("collection");
  if (s("depth") !== undefined) body["depth"] = int(s("depth") ?? "", "depth", 0);
  if (s("root") !== undefined) body["rootId"] = (s("root") ?? "").replace("-", ":");
  if (s("title") !== undefined) body["title"] = s("title");
  if (s("description") !== undefined) body["description"] = s("description");
  if (s("version") !== undefined) body["version"] = s("version");
  if (s("editor-type") !== undefined) body["editorType"] = s("editor-type");
  if (s("snapshot") !== undefined) {
    const v = (s("snapshot") ?? "").trim();
    body["snapshot"] = v === "page" ? [] : v.split(",").map((x) => x.trim().replace("-", ":"));
  }
  if (s("ids") !== undefined) body["ids"] = (s("ids") ?? "").split(",").map((x) => x.trim().replace("-", ":"));
  if (s("items") !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(s("items") ?? "", "utf8"));
    } catch {
      throw new CliFailure("USAGE", "--items must name a readable JSON file.");
    }
    body["items"] = parsed;
  }
  if (op.id === "plugin.eval" && typeof body["code"] !== "string")
    throw new CliFailure("USAGE", "plugin eval needs --code or --code-file.");
  if (op.cls === "write" && body["write"] !== true)
    throw new CliFailure("USAGE", `${op.id} is a write command: give --write, --expect-file-key and --label.`);
  if (op.id === "plugin.eval" && body["class"] === "write" && body["write"] !== true)
    throw new CliFailure("USAGE", "plugin eval --class write needs --write, --expect-file-key and --label.");
  return { op, body };
}

/** Command id for an error envelope when the parse fails: only a known id, never user input. */
function guessId(argv: string[]): string {
  const [a, b] = argv.filter((x) => !x.startsWith("-"));
  if (a === "call" && b !== undefined && OPS.some((o) => o.id === b)) return b;
  return (a !== undefined && opIdFromWords(a, b)) || "unknown";
}

async function loginLocal(timeoutSec: number): Promise<OkEnvelope<unknown> | ErrorEnvelope> {
  let s: Session | undefined;
  try {
    // Stop the daemon first to keep one browser per profile. The try block puts home directory errors in a JSON envelope.
    const d = await runningDaemon();
    if (d !== undefined) {
      await post(d, "/session/stop", {}, 10_000).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2000));
    }
    // Browser modules load only here (the other commands talk to the daemon).
    const { openSession } = await import("./browser.ts");
    const { authLogin } = await import("./commands.ts");
    s = await openSession({ profile: profileDir(), headless: false, sampleMemory: true });
    const data = await authLogin(s, timeoutSec);
    return okEnvelope("auth.login", data, await s.meta());
  } catch (e) {
    return errorEnvelope("auth.login", e, s ? await s.meta() : undefined);
  } finally {
    await s?.close().catch(() => undefined);
  }
}

export async function main(argv: string[]): Promise<OkEnvelope<unknown> | ErrorEnvelope> {
  let parsed: Parsed;
  try {
    parsed = parseCli(argv);
  } catch (e) {
    return errorEnvelope(guessId(argv), e);
  }
  const { op, body } = parsed;
  if (op.id === "auth.login") return loginLocal(typeof body["timeoutSec"] === "number" ? body["timeoutSec"] : 300);
  if (op.id === "session.status" || op.id === "session.stop") {
    // One request: the daemon file and the pid decide; a refused connection is a
    // stale file.
    let d: ReturnType<typeof readDaemonFile>;
    try {
      // daemonFile() checks the tool home (USAGE for a home outside the state root): a JSON error, not a stack
      //.
      const f = readDaemonFile();
      d = f !== undefined && alive(f.pid) ? f : undefined;
      // A dead pid: a stale file (the daemon process is gone).
      if (f !== undefined && d === undefined) fs.rmSync(daemonFile(), { force: true });
    } catch (e) {
      return errorEnvelope(op.id, e);
    }
    if (d === undefined) {
      const meta = { durationMs: 0, browser: { channel: "chrome" as const, headless: true }, daemon: false };
      return okEnvelope(op.id, op.id === "session.status" ? { running: false, tabs: [] } : { stopped: false }, meta);
    }
    // The daemon can end between the check and this call: answer with the envelope.
    try {
      return await post(d, op.route, {}, 15_000);
    } catch (e) {
      // A live pid that does not answer (for example a daemon that closes its tabs after a stop) is not "not running"
      // DAEMON_UNAVAILABLE, the file stays.
      return errorEnvelope(
        op.id,
        new CliFailure(
          "DAEMON_UNAVAILABLE",
          `The daemon did not answer: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`,
        ),
      );
    }
  }
  // A tool that the bridge does not support is refused without the daemon.
  const refusal = localRefusal(op.id, body);
  if (refusal !== undefined) return errorEnvelope(op.id, refusal);
  const timeoutMs = callTimeoutMs(
    op.route,
    body,
    (typeof body["timeoutSec"] === "number" ? body["timeoutSec"] : 90) * 1000 + 600_000,
  );
  try {
    return await callDaemon(op.route, body, timeoutMs);
  } catch (e) {
    // A lost or cut daemon answer is DAEMON_UNAVAILABLE (the call may have applied: check the journal and the file).
    if (!(e instanceof CliFailure))
      return errorEnvelope(
        op.id,
        new CliFailure(
          "DAEMON_UNAVAILABLE",
          `The daemon answer was lost: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`,
        ),
      );
    return errorEnvelope(op.id, e);
  }
}

/**
 * The idle time of `serve`: only `--idle <seconds>` (else FIGMA_HEADLESS_CLI_IDLE_SEC, else 900). Another argument is
 * USAGE before the daemon opens the profile (`serve --json` started the daemon).
 */
export function serveIdle(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  const rest = argv.slice(1);
  if (rest.length === 0) return Number(env["FIGMA_HEADLESS_CLI_IDLE_SEC"] ?? 900);
  const n = Number(rest[1]);
  if (rest.length !== 2 || rest[0] !== "--idle" || !Number.isInteger(n) || n < 1)
    throw new CliFailure("USAGE", "Usage: figma-headless-cli serve [--idle <seconds>]");
  return n;
}

/** Runs one CLI call (the launcher bin/figma-headless-cli and a direct `node src/cli.ts` call it). */
export async function runCli(argv: string[]): Promise<void> {
  if (argv[0] === "serve" || ((argv[0] === "help" || argv[0] === "--help") && argv.length > 1)) {
    let idle: number;
    try {
      if (argv[0] !== "serve") throw new CliFailure("USAGE", "Usage: figma-headless-cli help");
      idle = serveIdle(argv);
    } catch (e) {
      const env = errorEnvelope(argv[0] ?? "unknown", e);
      process.stdout.write(`${JSON.stringify(env, null, 2)}\n`);
      process.exitCode = exitCode(env);
      return;
    }
    const { serve } = await import("./daemon.ts");
    await serve(idle);
  } else if (argv[0] === "help" || argv[0] === "--help") {
    const lines = OPS.map((o) => `${o.id.padEnd(24)} ${o.cls.padEnd(8)} ${o.implemented ? "" : "(not implemented)"}`);
    process.stdout.write(`figma-headless-cli <group> <command> [url] [args] [flags]\n${lines.join("\n")}\n`);
  } else {
    const env = await main(argv);
    process.stdout.write(`${JSON.stringify(env, null, 2)}\n`);
    process.exitCode = exitCode(env);
  }
}

// Direct run (`node src/cli.ts`, and the daemon start of src/client.ts): argv[1] is this file (links resolved).
const argv1 = process.argv[1];
if (argv1 !== undefined && fs.existsSync(argv1) && fs.realpathSync(argv1) === fileURLToPath(import.meta.url)) {
  await runCli(process.argv.slice(2));
}
