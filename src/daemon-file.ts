// The daemon file <tool home>/daemon.json (mode 0600): pid, port, bearer token. Light module (no browser imports).
import fs from "node:fs";
import path from "node:path";
import { assertTestSandbox, toolHome } from "./paths.ts";

/**
 * Version of the client-daemon protocol (the envelopes). A client refuses a daemon of another version so that an old daemon cannot return incompatible envelopes. 2: TOOL_ERROR, version
 * ids. 3: BUSY with details.failStop after a fail-stop; the client does not send such a call again.
 * 4: library.publish always needs ownerWord, and the daemon file has mcpApps: a client must
 * not use a daemon of an older build. 5: no version save and no write script after the client left; session status
 * restSource. 6: the config setting unattendedPublish (a library.publish confirm without ownerWord). 7: a library.publish
 * confirm waits until Figma ends the publish (an older daemon closed the tab while Figma still assembled it). Increase it with
 * each change of the envelopes or of a gate rule.
 */
export const DAEMON_PROTOCOL = 7;

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  idleStopSec: number;
  /** Hash of the config of the daemon (src/config.ts): a client with another config is refused. */
  configHash?: string;
  /** DAEMON_PROTOCOL of the daemon (absent: a daemon before version 2). */
  protocol?: number;
  /**
   * ENABLE_MCP_APPS of the daemon ("" when not set): its upstream child registers the app tools by it, so the MCP list
   * follows it. Absent: an older daemon.
   */
  mcpApps?: string;
}

export function daemonFile(): string {
  return path.join(toolHome(), "daemon.json");
}

/** Writes the daemon file atomically with mode 0600 (the token is a secret of the local user). */
export function writeDaemonFile(info: DaemonInfo, file = daemonFile()): void {
  assertTestSandbox(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function readDaemonFile(file = daemonFile()): DaemonInfo | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as DaemonInfo;
  } catch {
    return undefined;
  }
}
