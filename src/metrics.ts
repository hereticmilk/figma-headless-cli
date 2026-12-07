// Peak memory of the browser process tree: `ps` samples each 500 ms.
// The root is the process whose command line has --user-data-dir=<profile>; its descendants are summed.
import { execFile } from "node:child_process";

export interface PsRow {
  pid: number;
  ppid: number;
  rssKiB: number;
  command: string;
}

export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && m[1] && m[2] && m[3] && m[4] !== undefined) {
      rows.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKiB: Number(m[3]), command: m[4] });
    }
  }
  return rows;
}

/** Sum of RSS (KiB) of the root processes (command contains marker, parent does not) and all their descendants. */
export function treeRssKiB(rows: PsRow[], marker: string): number {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const roots = rows.filter((r) => r.command.includes(marker) && !byPid.get(r.ppid)?.command.includes(marker));
  const children = new Map<number, PsRow[]>();
  for (const r of rows) {
    const list = children.get(r.ppid) ?? [];
    list.push(r);
    children.set(r.ppid, list);
  }
  let sum = 0;
  const seen = new Set<number>();
  const stack = [...roots];
  while (stack.length > 0) {
    const r = stack.pop();
    if (r === undefined || seen.has(r.pid)) continue;
    seen.add(r.pid);
    sum += r.rssKiB;
    stack.push(...(children.get(r.pid) ?? []));
  }
  return sum;
}

function psOnce(): Promise<string> {
  return new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,ppid=,rss=,command="], { maxBuffer: 32 * 1024 * 1024 }, (err, out) =>
      resolve(err ? "" : out),
    );
  });
}

export interface MemorySampler {
  stop(): Promise<number | undefined>;
}

/** Starts sampling. stop() returns the peak in MiB (1 decimal), or undefined if no sample found the tree. */
export function startMemorySampler(profile: string, intervalMs = 500): MemorySampler {
  const marker = `--user-data-dir=${profile}`;
  let peak = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      const kib = treeRssKiB(parsePs(await psOnce()), marker);
      if (kib > peak) peak = kib;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return peak > 0 ? Math.round((peak / 1024) * 10) / 10 : undefined;
    },
  };
}
