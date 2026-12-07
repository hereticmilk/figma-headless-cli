import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { parseRemoteSource } from '../src/sources/ref.ts';
import { restDocument } from '../src/sources/rest-json.ts';

// The original test ran the figdiff CLI over a fake REST transport. The port
// carries no CLI, no REST client and no version cache, so the same pinned
// fixtures go through the library path that the CLI used:
// restDocument -> normalizeRemoteDocument -> createInspectDiff -> render.
// The CLI `--exit-code` rule (src/cli.ts `hasResult` of the original) is:
// exit 3 when added, removed, changed or indeterminate is not 0.

const root = new URL('./fixtures/remote-history/', import.meta.url);
const provenance = JSON.parse(readFileSync(new URL('provenance.json', root), 'utf8'));
const snapshots = new Map([
  [provenance.before, readFileSync(new URL('before.json', root), 'utf8')],
  [provenance.after, readFileSync(new URL('after.json', root), 'utf8')],
]);

const exitsWithChanges = diff => diff.summary.added !== 0 || diff.summary.removed !== 0 ||
  diff.summary.changed !== 0 || diff.summary.indeterminate !== 0;

test('real remote history prints observed CSS changes and reuses pinned snapshots offline', () => {
  const fileUrl = `https://www.figma.com/design/${provenance.fileKey}/Design-Kit`;
  const load = (source) => normalizeRemoteDocument(
    restDocument(JSON.parse(snapshots.get(source.versionId)), { fileKey: source.fileKey, versionId: source.versionId }),
    source,
    { colorProfile: undefined },
  );

  // `--remote <url> --from <before> --to <after> --exit-code`: the CLI pinned
  // the one URL source at each version id.
  const history = parseRemoteSource(fileUrl);
  const diff = createInspectDiff(
    load({ ...history, versionId: provenance.before }),
    load({ ...history, versionId: provenance.after }),
  );
  const stdout = renderInspectDiff(diff);
  assert.equal(exitsWithChanges(diff), true);
  assert.match(stdout, /Filter Button/u);
  for (const edge of ['top-left', 'top-right', 'bottom-right', 'bottom-left']) {
    assert.match(stdout, new RegExp(`- border-${edge}-radius: 1000px;\\n\\+ border-${edge}-radius: 12px;`, 'u'));
  }
  assert.doesNotMatch(stdout, /guid|boundVariables|VariableID|schemaVersion|unresolved-variable|6148:6995/u);

  // `--remote <url>?version-id=<before> --remote <url>?version-id=<after>
  // --exit-code --changelog`.
  const pinned = createInspectDiff(
    load(parseRemoteSource(`${fileUrl}?version-id=${provenance.before}`)),
    load(parseRemoteSource(`${fileUrl}?version-id=${provenance.after}`)),
  );
  const changelog = renderInspectChangelog(pinned);
  assert.equal(exitsWithChanges(pinned), true);
  assert.match(changelog, /Changelog for/);
  assert.match(changelog, /border-top-left-radius: 1000px -> 12px/);
  assert.doesNotMatch(changelog, /guid|boundVariables|VariableID|schemaVersion|6148:6995/);
});
