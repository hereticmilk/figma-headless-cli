// User config of figma-headless-cli: the values that belong to one user or team (work files, write targets, names,
// folders). The code has safe defaults: no work file, no write target, no file or branch name for create.
//
// File: $FIGMA_HEADLESS_CLI_CONFIG if set (the file must exist), else
// ${XDG_CONFIG_HOME:-~/.config}/figma-headless-cli/config.json if it exists, else the defaults. JSON; an unknown field
// is an error (a typo must not change the policy without notice). A relative path in the file resolves against the
// folder of the real path of the file (a symbolic link to the file resolves first); "~/" is the home folder.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliFailure } from "./errors.ts";

export interface FileRef {
  key: string;
  name: string;
}

export interface TestFolder {
  /** Project id of the folder (the number in /files/<team>/folder/<id>). */
  id: string;
  /** Exact folder name (REST /v1/files/:key/meta folder_name, and the "Move file" dialog). */
  name: string;
  /** URL of the folder page (file create opens it). */
  url: string;
}

export interface Config {
  /** Real path of the config file, or null for the defaults. */
  file: string | null;
  /** sha256 (first 16 hex) of the resolved config: the daemon and the journal record it. */
  hash: string;
  /** State root: profiles, daemon file, guards, shots. Default ~/.figma-headless-cli. */
  home: string;
  /** Journal folder. Default <home>/journal. */
  journalDir: string;
  /** Folders where local output tools (figma_export_tokens and others) may write. The tool home is always allowed. */
  outputRoots: string[];
  /** Work files: read only; a write or gate needs --work-file (and an owner word on confirm). */
  workFiles: FileRef[];
  /** True: no access to work files, also no read. */
  blockWorkFiles: boolean;
  /** Scratch files (and their branches): write targets without a location proof. */
  scratchKeys: string[];
  /** Other keys that the owner permits as write targets. */
  releasedKeys: string[];
  /** The test folder: a file proved to be in it is a write target. Null: no test folder. */
  testFolder: TestFolder | null;
  /** Project id of the owner's Drafts (file create rename check), or null. */
  draftsProjectId: string | null;
  /** Names that file create may give a new file in Drafts. */
  draftsFileNames: string[];
  /** Regular expression for names of new files in the test folder, or null (file create in the folder refused). */
  testFileNamePattern: RegExp | null;
  /** Names that branch create may use. */
  branchNames: string[];
  /** Text after the title of each version that the tool saves. */
  versionSuffix: string;
  /** Extra lines for the MCP server instructions (for example the names of the work files). */
  mcpInstructions: string;
  /**
   * Source of the facts that the Figma REST API can give (src/rest.ts): "auto" (REST when FIGMA_ACCESS_TOKEN is set,
   * else the page), "token" (REST only), "no-token" (never REST). Config "restMode"; the environment variable
   * FIGMA_HEADLESS_CLI_REST_MODE overrides it, so it is part of the config hash (a daemon with another mode gives
   * CONFIG_MISMATCH).
   */
  restMode: RestMode;
  /**
   * "Publish without a person": true lets a library.publish confirm on a file that is not
   * a work file go with the plan code only, without ownerWord (for CI). Off by default. Config "unattendedPublish";
   * the environment variable FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH ("1"/"true" or "0"/"false") overrides it. Part of
   * the config hash. Other gates do not change.
   */
  unattendedPublish: boolean;
  /** Where unattendedPublish comes from: "default", "config" (the field) or "env" (the environment variable). */
  unattendedPublishSource: "default" | "config" | "env";
}

export const REST_MODES = ["auto", "token", "no-token"] as const;
export type RestMode = (typeof REST_MODES)[number];

const FIELDS = new Set([
  "$schema",
  "home",
  "journalDir",
  "outputRoots",
  "workFiles",
  "blockWorkFiles",
  "scratchKeys",
  "releasedKeys",
  "testFolder",
  "draftsProjectId",
  "draftsFileNames",
  "testFileNamePattern",
  "branchNames",
  "versionSuffix",
  "mcpInstructions",
  "restMode",
  "unattendedPublish",
]);

const KEY_RE = /^[A-Za-z0-9]{10,64}$/;
const ID_RE = /^[0-9]{1,30}$/;

function bad(file: string, message: string): CliFailure {
  return new CliFailure("CONFIG_INVALID", `Config ${file}: ${message}`, { file });
}

/** The config file to read, or null for the defaults. */
export function configFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const set = env["FIGMA_HEADLESS_CLI_CONFIG"];
  if (set !== undefined && set !== "") {
    if (!fs.existsSync(set))
      throw new CliFailure("CONFIG_INVALID", `FIGMA_HEADLESS_CLI_CONFIG names a missing file: ${set}`, { file: set });
    return fs.realpathSync(set);
  }
  const base =
    env["XDG_CONFIG_HOME"] !== undefined && env["XDG_CONFIG_HOME"] !== ""
      ? env["XDG_CONFIG_HOME"]
      : path.join(env["HOME"] ?? os.homedir(), ".config");
  const f = path.join(base, "figma-headless-cli", "config.json");
  return fs.existsSync(f) ? fs.realpathSync(f) : null;
}

function resolvePath(v: string, dir: string, home: string): string {
  if (v === "~") return home;
  if (v.startsWith("~/")) return path.join(home, v.slice(2));
  return path.resolve(dir, v);
}

/** Reads and checks the config. Pure apart from the file read: tests give their own env. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const file = configFile(env);
  const userHome = env["HOME"] ?? os.homedir();
  let raw: Record<string, unknown> = {};
  if (file !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw bad(file, `not valid JSON (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw bad(file, "must be an object.");
    raw = parsed as Record<string, unknown>;
  }
  const where = file ?? "(defaults)";
  for (const k of Object.keys(raw)) if (!FIELDS.has(k)) throw bad(where, `unknown field "${k}".`);
  const dir = file !== null ? path.dirname(file) : userHome;

  const str = (k: string, def: string): string => {
    const v = raw[k];
    if (v === undefined) return def;
    if (typeof v !== "string") throw bad(where, `"${k}" must be a string.`);
    return v;
  };
  const strOrNull = (k: string, re?: RegExp): string | null => {
    const v = raw[k];
    if (v === undefined || v === null) return null;
    if (typeof v !== "string" || v === "" || (re !== undefined && !re.test(v)))
      throw bad(where, `"${k}" is not valid.`);
    return v;
  };
  const strList = (k: string, re?: RegExp): string[] => {
    const v = raw[k];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "" || (re !== undefined && !re.test(x))))
      throw bad(where, `"${k}" must be a list of ${re === KEY_RE ? "file keys" : "non-empty strings"}.`);
    return [...(v as string[])];
  };

  const homeRaw = raw["home"];
  if (homeRaw !== undefined && (typeof homeRaw !== "string" || homeRaw === ""))
    throw bad(where, '"home" must be a path.');
  const home =
    typeof homeRaw === "string" ? resolvePath(homeRaw, dir, userHome) : path.join(userHome, ".figma-headless-cli");
  const journalRaw = raw["journalDir"];
  if (journalRaw !== undefined && (typeof journalRaw !== "string" || journalRaw === ""))
    throw bad(where, '"journalDir" must be a path.');
  const journalDir =
    typeof journalRaw === "string" ? resolvePath(journalRaw, dir, userHome) : path.join(home, "journal");

  // { "<file key>": "<name>", ... }: a map, so that a secret scanner does not read a "key" field as an API key.
  const wf = raw["workFiles"];
  let workFiles: FileRef[] = [];
  if (wf !== undefined) {
    if (
      wf === null ||
      typeof wf !== "object" ||
      Array.isArray(wf) ||
      Object.entries(wf).some(([k, v]) => !KEY_RE.test(k) || typeof v !== "string" || v === "")
    )
      throw bad(where, '"workFiles" must be an object { "<file key>": "<name>" }.');
    workFiles = Object.entries(wf as Record<string, string>).map(([key, name]) => ({ key, name }));
  }

  const block = raw["blockWorkFiles"];
  if (block !== undefined && typeof block !== "boolean") throw bad(where, '"blockWorkFiles" must be true or false.');

  const tf = raw["testFolder"];
  let testFolder: TestFolder | null = null;
  if (tf !== undefined && tf !== null) {
    const o = tf as Record<string, unknown>;
    if (
      typeof tf !== "object" ||
      Array.isArray(tf) ||
      Object.keys(o).some((k) => !["id", "name", "url"].includes(k)) ||
      typeof o["id"] !== "string" ||
      !ID_RE.test(o["id"]) ||
      typeof o["name"] !== "string" ||
      o["name"] === "" ||
      typeof o["url"] !== "string" ||
      !/^https:\/\/www\.figma\.com\/files\/[0-9]+\/(project|folder)\/[0-9]+\/?$/.test(o["url"]) ||
      !o["url"].replace(/\/$/, "").endsWith(`/${o["id"]}`)
    )
      throw bad(
        where,
        '"testFolder" must be { "id": <project id>, "name": <exact folder name>, "url": "https://www.figma.com/files/<team>/folder/<id>" } with the same id in the URL.',
      );
    testFolder = { id: o["id"], name: o["name"], url: o["url"] };
  }

  const pat = strOrNull("testFileNamePattern");
  let testFileNamePattern: RegExp | null = null;
  if (pat !== null) {
    if (!pat.startsWith("^") || !pat.endsWith("$"))
      throw bad(where, '"testFileNamePattern" must start with ^ and end with $.');
    try {
      // The whole name must match, also when the pattern has an alternation.
      testFileNamePattern = new RegExp(`^(?:${pat})$`);
    } catch (e) {
      throw bad(where, `"testFileNamePattern": ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const modeRaw = raw["restMode"];
  if (modeRaw !== undefined && !REST_MODES.includes(modeRaw as RestMode))
    throw bad(where, `"restMode" must be one of ${REST_MODES.join(", ")}.`);
  const modeEnv = env["FIGMA_HEADLESS_CLI_REST_MODE"];
  if (modeEnv !== undefined && modeEnv !== "" && !REST_MODES.includes(modeEnv as RestMode))
    throw new CliFailure(
      "CONFIG_INVALID",
      `FIGMA_HEADLESS_CLI_REST_MODE must be one of ${REST_MODES.join(", ")} (it is "${modeEnv}").`,
    );
  const restMode: RestMode =
    modeEnv !== undefined && modeEnv !== "" ? (modeEnv as RestMode) : ((modeRaw as RestMode | undefined) ?? "auto");

  const unattendedRaw = raw["unattendedPublish"];
  if (unattendedRaw !== undefined && typeof unattendedRaw !== "boolean")
    throw bad(where, '"unattendedPublish" must be true or false.');
  const unattendedEnv = env["FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH"];
  let unattendedPublish = unattendedRaw === true;
  let unattendedPublishSource: Config["unattendedPublishSource"] = unattendedRaw === undefined ? "default" : "config";
  if (unattendedEnv !== undefined && unattendedEnv !== "") {
    if (!["1", "true", "0", "false"].includes(unattendedEnv))
      throw new CliFailure(
        "CONFIG_INVALID",
        `FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH must be 1, true, 0 or false (it is "${unattendedEnv}").`,
      );
    unattendedPublish = unattendedEnv === "1" || unattendedEnv === "true";
    unattendedPublishSource = "env";
  }

  const rootsRaw = strList("outputRoots");
  const cfg: Omit<Config, "hash"> = {
    file,
    home,
    journalDir,
    outputRoots: rootsRaw.map((r) => resolvePath(r, dir, userHome)),
    workFiles,
    blockWorkFiles: block === true,
    scratchKeys: strList("scratchKeys", KEY_RE),
    releasedKeys: strList("releasedKeys", KEY_RE),
    testFolder,
    draftsProjectId: strOrNull("draftsProjectId", ID_RE),
    draftsFileNames: strList("draftsFileNames"),
    testFileNamePattern,
    branchNames: strList("branchNames"),
    versionSuffix: str("versionSuffix", " (figma-headless-cli)"),
    mcpInstructions: str("mcpInstructions", ""),
    restMode,
    unattendedPublish,
    unattendedPublishSource,
  };
  // A key can not be both a work file and a write target without a proof.
  const work = new Set(cfg.workFiles.map((w) => w.key));
  const both = [...cfg.scratchKeys, ...cfg.releasedKeys].find((k) => work.has(k));
  if (both !== undefined) throw bad(where, `key ${both} is a work file and also a scratch or released key.`);
  if (testFolder === null && testFileNamePattern !== null)
    throw bad(where, '"testFileNamePattern" needs "testFolder".');
  if (cfg.draftsFileNames.some((name) => testFileNamePattern?.test(name) === true))
    throw bad(where, '"draftsFileNames" must not match "testFileNamePattern".');
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ ...cfg, testFileNamePattern: pat }))
    .digest("hex")
    .slice(0, 16);
  return { ...cfg, hash };
}

/** The config of this process, read once at the first use. */
let cached: Config | undefined;
export function config(): Config {
  cached ??= loadConfig();
  return cached;
}

/** Test hook: read the config again (after a change of process.env). */
export function reloadConfig(): Config {
  cached = undefined;
  return config();
}

/**
 * The daemon checks before each operation that the config file still gives the config that it started with: a change
 * (for example a new work file or blockWorkFiles: true) must not wait for a daemon restart. session
 * status and session stop stay possible, so that the user can stop the daemon. Throws CONFIG_MISMATCH, or
 * CONFIG_INVALID when the file is now invalid or missing.
 */
export function assertConfigUnchanged(opId: string, started: Config, load: () => Config = loadConfig): void {
  if (opId === "session.status" || opId === "session.stop") return;
  const now = load();
  if (now.hash !== started.hash)
    throw new CliFailure(
      "CONFIG_MISMATCH",
      `The config changed after the daemon started (${started.hash} -> ${now.hash}). Stop the daemon with "figma-headless-cli session stop", then call again.`,
      { daemonConfigHash: started.hash, currentConfigHash: now.hash },
    );
}

/**
 * Config watch of the daemon: returns a check that calls stop(reason) once the config file gives
 * another config or can not be read. The daemon runs it on a timer, so an edited or broken config stops it without a
 * `session stop` (a CLI with a broken config can not find the daemon file).
 */
export function configWatch(
  started: Config,
  stop: (reason: string) => void,
  load: () => Config = loadConfig,
): () => void {
  return () => {
    let reason: string | undefined;
    try {
      const now = load();
      if (now.hash !== started.hash) reason = `the config changed (${started.hash} -> ${now.hash})`;
    } catch (e) {
      reason = `the config is not readable: ${e instanceof CliFailure ? `${e.code} ` : ""}${e instanceof Error ? e.message : String(e)}`;
    }
    if (reason !== undefined) stop(reason);
  };
}
