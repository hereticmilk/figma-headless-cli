// Parser of the "Version history" list from its ARIA snapshot (computed roles and names; no DOM class names).
// Shape seen 2026-12-03: listitem > [img] button "<label>" [button "More options for version"] text: <description>
// [group "Version editors, n total": <names>] text: <when>. Editor names are never read.

/**
 * One version. Panel entries have no version ID. The REST list (src/ui-ops.ts versionsFromRest) gives the ID and createdAt.
 */
export interface HistoryEntry {
  id?: string;
  label: string;
  description?: string;
  when?: string;
  createdAt?: string;
}

const WHEN_RE =
  /^(.*?)\s*(\d+ (?:seconds?|minutes?|hours?|days?|weeks?|months?|years?) ago|\d{1,2}:\d{2} [AP]M|[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?(?:,? \d{1,2}:\d{2} [AP]M)?)$/;

function unquote(line: string): string {
  const t = line.trim().replace(/^- /, "");
  return t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1).replace(/''/g, "'") : t;
}

/**
 * Decodes a string that Playwright quoted (playwright-core 1.65.1 coreBundle.js): a button name is JSON.stringify(name);
 * a YAML value in double quotes has the escapes \\ \" \b \f \n \r \t \xNN, and JSON adds \uNNNN. Text with
 * an unknown escape stays as it is.
 */
function decodeQuoted(body: string): string {
  let bad = false;
  const out = body.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)/g, (_m, c: string) => {
    if (c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
    const map: Record<string, string> = { "\\": "\\", '"': '"', b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", "/": "/" };
    const v = map[c];
    if (v === undefined) bad = true;
    return v ?? `\\${c}`;
  });
  return bad ? body : out;
}

/**
 * A YAML scalar of an ARIA snapshot without its quotes: double quotes (escapes decoded) and single quotes ('' is ').
 * Shared by the readers of ARIA snapshots (the restore guard read a
 * quoted editor name with its quotes).
 */
export function yamlValue(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return decodeQuoted(v.slice(1, -1));
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

export function parseHistorySnapshot(snapshot: string, limit: number): HistoryEntry[] {
  return parseHistory(snapshot, limit).entries;
}

/** Rows of the panel list without a readable title (not "Latest"): version.list reports their number. */
export function unreadableHistoryRows(snapshot: string): number {
  return parseHistory(snapshot, Number.MAX_SAFE_INTEGER).unreadable;
}

/** One parse for the entries and the count of rows without a readable title. */
export function parseHistory(snapshot: string, limit: number): { entries: HistoryEntry[]; unreadable: number } {
  const out: HistoryEntry[] = [];
  let unreadable = 0;
  const items = snapshot.split(/\n\s*- listitem:/).slice(1);
  for (const item of items) {
    let label = "";
    const texts: string[] = [];
    for (const raw of item.split("\n")) {
      const line = unquote(raw);
      const b = /^button "(.*)"(?: \[[a-z]+\])*:?$/.exec(line);
      if (b?.[1] !== undefined) {
        const name = decodeQuoted(b[1]);
        if (label === "" && name !== "View version" && name !== "More options for version") label = name;
        continue;
      }
      const tx = /^text: (.*)$/.exec(line);
      if (tx?.[1] !== undefined) texts.push(yamlValue(tx[1].trim()));
    }
    if (label === "") {
      unreadable++;
      continue;
    }
    if (label === "Latest" || out.length >= limit) continue;
    const joined = texts.join(" ").trim();
    const m = WHEN_RE.exec(joined);
    const description = (m ? m[1] : joined)?.trim() ?? "";
    const when = m?.[2]?.trim();
    out.push({ label, ...(description ? { description } : {}), ...(when ? { when } : {}) });
  }
  return { entries: out, unreadable };
}
