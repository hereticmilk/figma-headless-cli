// Fixed asset identifiers have 32 leading zeros. File identifiers in fixture fields have 14 leading Fs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// A file URL to a path (URL.pathname keeps %20, so a checkout path with a space failed with ENOENT).
const toPath = (url) => fileURLToPath(url);
const root = toPath(new URL('./fixtures/', import.meta.url));
const files = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? files(p) : n.endsWith('.json') ? [p] : [];
});

test('fixtures: every 40-hex asset identifier and 22-character file key in a key field is a fixed fake', () => {
  const real = [];
  for (const f of files(root)) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/(?<![a-f0-9])([a-f0-9]{40})(?![a-f0-9])/gi))
      if (!m[1].startsWith('0'.repeat(32))) real.push(`${f.slice(root.length)} asset key ${m[1].slice(0, 6)}…`);
    for (const m of t.matchAll(/[Kk]ey"\s*:\s*"([A-Za-z0-9]{22})"/g))
      if (!m[1].startsWith('F'.repeat(14))) real.push(`${f.slice(root.length)} ...Key ${m[1].slice(0, 4)}…`);
  }
  assert.deepEqual(real, []);
});

test('fixture root: a checkout path with a space resolves to a real path', () => {
  // Built from this file's own URL, so the test also holds on Windows (a drive letter).
  const here = toPath(new URL('./', import.meta.url));
  assert.equal(toPath(new URL('./Figma%20Tools/fixtures/', import.meta.url)), join(here, 'Figma Tools', 'fixtures') + sep);
});
