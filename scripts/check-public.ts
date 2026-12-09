// Scan the source export before release. Usage: node scripts/check-public.ts.
// Reports matching rules and paths. Reads files only.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const buildDirectories = new Set(["dist", path.join("figdiff", "dist")]);
const reviewReferences = [
  /\bcc-[a-z]\d+-\d+\b/i,
  /\b(?:(?:cfg-c|cdn-r|notoken-h|capture-h|compare-h)\d+(?:r\d+|cc\d*)?|[a-h]\d*-cc\d*|p\d+c\d+)\b|\b[a-h]\d+(?=-\$\{process\.pid\})/i,

  /\btest\([ \t]*["'`]ug[ \t]+/i,
  /\b(?:[rR][1-9]\d?[ \t]+[A-Z]\d+|[Ff]ull[ \t]+review[ \t]+P\d{2}[a-z]?|[Ii]ntegrated[ \t]+review|[Rr]eview[ \t]+of[ \t]+the[ \t]+integrated[ \t]+branch|[Bb]ridge[ \t]+design[ \t]+P[1-9]|events[-]proof|probe[-]api|run-(?:bs|design|final)[0-9-]*|[Rr][1-9]\d?[a-z]?-[A-Za-z]?\d+|(?:[A-F]|RT)[1-9]\d?-\d+|P\d{2}[a-z]?(?:-|[ \t]+(?:#[ \t]*|item[ \t]+))\d+)\b/,
  /\b(?:red[ -]?team\d*|review[ -](?:rounds?|parts?|findings?|fixes)|reviews?[ -]\d+|rounds?[ -]\d+[a-z]?|checkpoint[ -]\d+|(?:full(?:-branch)?|final|internal|astra)[ -]review|closing[ -](?:re[ -]?)?checks?|(?:owner(?:['’]s)?|user)[ \t]+decision(?:[ \t]+\d{4}-\d{2}-\d{2}|[ \t]*\([ \t]*\d{4}-\d{2}-\d{2}))\b/i,
  /\b(?:(?:plan|scoped|group[ \t]+\d+)[ \t]+reviews?|open[ \t]+findings?|findings?[ \t]+\d+|owner[ \t]+exception|stage[ \t]+\d+|rule[ \t]+13|coordinator[ \t]+(?:decision|report|rule)|(?:OF|N)\d+[ -](?:fixes|regression))\b/i,
  /(?:^|["'`]|\/\/[ \t]*|\/\*\*?[ \t]*|\n[ \t]*\*[ \t]*)[A-HNPRX][1-9]\d*(?=[:#])|\b[A-HNPRX][1-9]\d*[ \t]+(?:finding|sweep|fail-stop|item[ \t]+\d+|change[ \t]+read|replaces[ \t]+the[ \t]+retired[ \t]+tab)\b/,
  /\([ \t]*X[1-9]\d*[ \t]*\)|\bcounterexamples?[ \t]+X[1-9]\d*\b/,
  /\bN[1-9]\d*(?=\b|_)|\bclaim[ \t]+C\d+\b|\bgate[ \t]+G[1-9]\d*\b|\bP[1-9]\d*(?:,[ \t]*|[ \t]+and[ \t]+)P[1-9]\d*\b|\b[Rr][Tt][1-9]\d*(?=-)/,
  /\b(?:integrate[ \t]+[A-Z]\d+|design-[PR][1-9]\d*|stage\d+-[A-Z]\d+|[NP]\d+\.test\.[cm]?[jt]s)\b/i,
];
// Images that a person checked: their bytes are compressed image data only, so a text search gives random matches.
// The content check skips a file only when its SHA-256 is the approved one; any change of the file checks it again.
// docs/assets/cover.png (2026-12-09, tagline "for CI, scripts, and agents."): chunks IHDR, IDAT and IEND only; the image stream has exactly the size that
// IHDR gives (2560 x 1280, RGB) and no bytes after it.
export const approvedBinaries = new Map<string, string>([
  ["docs/assets/cover.png", "87a8ad0835d5482fee99f086b2b188a982acc45407d89753420b7befa7f7ad89"],
]);

const fixedRules: [string, RegExp][] = [
  ["home directory", /\/(?:Users|home)\/|[A-Z]:[\\/](?:Users|Documents and Settings)[\\/]/i],
  ["email address", /\b[\w.%+-]+@(?!example\.(?:com|org|net)\b)[\w.-]+\.[a-z]{2,}\b/i],
  ["internal path", /\.(?:context|agent-runs|tooling|worktrees)[\\/]|\b(?:DesignOps|R&D)[\\/]|\bHome Repo\b/i],
  [
    "internal reference",
    /\b(?:[Dd]-\d{3}|[Oo][Ff]\d+|\d{8}-\d{6}-R[0-3]-diff\.md|(?:msg|ctx|task|run|item)_[a-f0-9]{12,}|tp-\d{5,}-[a-z0-9-]+)\b/,
  ],
  ["Figma access token", /\bfigd_[A-Za-z0-9_-]{38,42}(?![A-Za-z0-9_-])/i],
  ["signed URL", /\b(?:X-(?:Amz|Goog)-(?:Credential|Signature)|Key-Pair-Id)=/i],
];

const sampleIds = new Set([
  "111111111",
  "111222333",
  "222333444",
  "123456789",
  "11223344",
  "47000001",
  "987654321",
  "0123456789",
]);
// Public fixture dates, sample snapshot suffixes, and numeric constants.
const publicNumbers = new Set([
  "00000000",
  "00000001",
  "00000002",
  "10485760",
  "12000000",
  "1103515245",
  "1234567000",
  "1234567890",
  "20260807",
  "20260811",
  "20260814",
  "20261005",
  "20261008",
  "20261009",
  "20261110",
  "2147483646",
  "2147483647",
  "2147483648",
  "4294967295",
]);
// Exact aliases used by offline tests and example file links.
const sampleKeys = new Set([
  "1000000000000000001",
  "AbC123fileKey",
  "BRANCHKEY01",
  "BRANCHKEY1",
  "BRANCHKEY2",
  "DemoFileKey1234567890",
  "EffectsFile",
  "MAINKEY0001",
  "MAINKEY001",
  "OTHERFILE1",
  "OTHERKEY01",
  "OtherKey999",
  "PROVENKEY1",
  "RELOADKEY1",
  "RETRYKEY01",
  "SAMEKEY001",
  "SESSIONKEY1",
  "TESTFILE01",
  "abcdefghij",
  "zZ9YyXx8wW7",
]);
const fakeKey = /^(?:[A-Za-z]*([A-Za-z])\1{4,}|[A-Za-z]*0{4,}[A-Za-z0-9]+|F{14}\d{8})$/;
const isSampleKey = (key: string): boolean => sampleKeys.has(key) || fakeKey.test(key);
// Use the URL parser's key lengths for explicit fields and links. Keep the
// standalone check specific to 22-character keys to avoid ordinary text.
function hasFileKey(text: string): boolean {
  const withoutIntegrity = text.replace(/("integrity":\s*)"sha(?:1|256|512)-[A-Za-z0-9+/=]+"/g, "$1");
  const keyFields = /["'](?:fileKey|mainFileKey|branchKey|branchOfFileKey)["']\s*:\s*["']([A-Za-z0-9]{10,64})["']/gi;
  for (const [, key] of withoutIntegrity.matchAll(keyFields)) {
    if (key !== undefined && !isSampleKey(key)) return true;
  }
  const urls =
    /\/(?:design|file|board|slides|site|make|branch|files|proto)\/([A-Za-z0-9]{10,64})(?![A-Za-z0-9])|[?&]branch-id=([A-Za-z0-9]{10,64})(?![A-Za-z0-9])/g;
  for (const match of withoutIntegrity.matchAll(urls)) {
    if (!isSampleKey(match[1] ?? match[2] ?? "")) return true;
  }
  for (const [key] of withoutIntegrity.matchAll(/\b[A-Za-z0-9]{22}\b/g)) {
    if (key === "originalSnapshotSha256") continue;
    const mixed = /[A-Z]/.test(key) && /[a-z]/.test(key) && /[0-9]/.test(key);
    const alternatingCase = (key.match(/[A-Z]+/g)?.length ?? 0) >= 5;
    if ((mixed || alternatingCase) && !isSampleKey(key)) return true;
  }
  return false;
}

function hasNumericId(text: string): boolean {
  const numericIds =
    /(?:\/(?:folder|project)\/|[?&](?:folder|project)-id=)(\d{7,})(?!\w)|["'](?:draftsProjectId|projectId|folderId)["']\s*:\s*["']?(\d{7,})|(?<![\w.])(\d{8,10}|\d{19})(?!\w|\.\d)/gi;
  for (const [, urlId, fieldId, bareId] of text.matchAll(numericIds)) {
    if (bareId !== undefined && publicNumbers.has(bareId)) continue;
    const id = urlId ?? fieldId ?? bareId ?? "";
    if (!sampleIds.has(id) && !/^10{15}\d{3}$/.test(id)) return true;
  }
  return false;
}

function hasAssetKey(text: string): boolean {
  const keys = /(?<![a-f0-9])([a-f0-9]{40})(?![a-f0-9])/gi;
  return Array.from(text.matchAll(keys)).some(([, key]) => !key?.startsWith("0".repeat(32)));
}

// Read escapes in JSON string tokens while keeping field names and values together.
function decodeJsonStrings(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (token) => {
    if (!token.includes("\\")) return token;
    try {
      return `"${JSON.parse(token) as string}"`;
    } catch {
      return token;
    }
  });
}

function decodeUrls(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>`]+/gi, (url) =>
    url.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    }),
  );
}

const publicAuthor = "\u0041rtur Tret\u00fchin";
const copyright = `Copyright (c) 2026 ${publicAuthor}`;
const publicAttribution = new Map([
  ["NOTICE", copyright],
  [path.join("Formula", "figma-headless-cli.rb"), `# ${copyright}`],
  ["package.json", `"author": ${JSON.stringify(publicAuthor)}`],
]);

export function scanPublicSource(
  root: string,
  privateTerms: readonly string[] = [],
  approved: ReadonlyMap<string, string> = approvedBinaries,
): string[] {
  const pattern = privateTerms
    .map((term) => {
      // A trailing asterisk marks a prefix. Other terms match in full.
      const prefix = term.length > 1 && term.endsWith("*");
      const literal = (prefix ? term.slice(0, -1) : term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return prefix ? literal : `${literal}(?![\\p{L}\\p{N}])`;
    })
    .join("|");
  const privateTerm = pattern ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})`, "iu") : undefined;
  const findings = new Set<string>();
  function checkPatterns(text: string, location: string): void {
    const historyText = text.replace(/\r?\n[ \t]*(?:(?:\/\/|\*)[ \t]*)?/g, " ");
    for (const [rule, pattern] of fixedRules) {
      const review =
        rule === "internal reference" &&
        reviewReferences.some((pattern) => pattern.test(text) || pattern.test(historyText));
      if (pattern.test(text) || review) findings.add(`${location}: ${rule}`);
    }
    const attribution = publicAttribution.get(location);
    const privateText =
      attribution === undefined
        ? text
        : text
            .split("\n")
            .filter((line) => {
              const entry = line.trim();
              return (location === "package.json" ? entry.replace(/,$/, "") : entry) !== attribution;
            })
            .join("\n");
    if (privateTerm?.test(privateText)) findings.add(`${location}: private name`);
    if (hasAssetKey(text)) findings.add(`${location}: Figma asset key`);
    if (hasFileKey(text)) findings.add(`${location}: Figma file key`);
    if (hasNumericId(text)) findings.add(`${location}: Figma numeric ID`);
  }

  function check(text: string, location: string): void {
    checkPatterns(text, location);
    if (!text.includes("%")) return;
    const decoded = decodeUrls(text);
    if (decoded !== text) checkPatterns(decoded, location);
  }

  function walk(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(root, file);
      if (relative === ".git") continue;
      if (entry.isDirectory() && (entry.name === "node_modules" || buildDirectories.has(relative))) continue;
      check(entry.isDirectory() ? `${entry.name}/` : entry.name, `${relative} (name)`);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(file);
        const hash = approved.get(relative.split(path.sep).join("/"));
        if (hash !== undefined && crypto.createHash("sha256").update(bytes).digest("hex") === hash) continue;
        const body = bytes.toString("utf8");
        check(body, relative);
        if (path.extname(file).toLowerCase() === ".json" && body.includes("\\")) {
          const decoded = decodeJsonStrings(body);
          if (decoded !== body) check(decoded, relative);
        }
      } else findings.add(`${relative}: expected a regular file or directory`);
    }
  }

  walk(root);
  return [...findings];
}

if (import.meta.main) {
  const termsPath = process.env["FIGMA_PUBLIC_TERMS_FILE"] ?? path.resolve(root, "..", ".figma-public-terms.json");
  if (!fs.existsSync(termsPath)) {
    throw new Error("Set FIGMA_PUBLIC_TERMS_FILE to the path of a JSON file outside the source export.");
  }
  const canonicalTermsPath = fs.realpathSync.native(termsPath);
  const relativeTermsPaths = [
    path.relative(root, termsPath),
    path.relative(fs.realpathSync.native(root), canonicalTermsPath),
  ];
  if (
    relativeTermsPaths.some(
      (relative) => !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`),
    )
  ) {
    throw new Error("The private terms file must be outside the source export.");
  }
  const privateTerms: unknown = JSON.parse(fs.readFileSync(canonicalTermsPath, "utf8"));
  if (
    !Array.isArray(privateTerms) ||
    privateTerms.length === 0 ||
    privateTerms.some((term) => typeof term !== "string" || term.length === 0 || term !== term.trim())
  ) {
    throw new Error(
      "The public source terms file must contain a nonempty array of strings without surrounding whitespace.",
    );
  }
  const findings = scanPublicSource(root, privateTerms as string[]);
  if (findings.length > 0) {
    console.error(findings.join("\n"));
    process.exitCode = 1;
  } else console.log("Public source check passed.");
}
