import assert from 'node:assert/strict';
import test from 'node:test';

import { FigDiffError } from '../src/errors.ts';
import {
  NO_SOURCE_IDENTITY,
  parseRemoteSource,
  parseSourceRefs,
  sameSourceIdentity,
  stableSourceIdentity,
} from '../src/sources/ref.ts';

/** The code and the message of the error a call throws, or `null`. */
function failure(operation) {
  try {
    operation();
  } catch (error) {
    assert.ok(error instanceof FigDiffError, `not a FigDiffError: ${error}`);
    return { code: error.code, message: error.message };
  }
  return null;
}

function rejects(operation, code) {
  const thrown = failure(operation);
  assert.notEqual(thrown, null, 'expected a FigDiffError');
  assert.equal(thrown.code, code, thrown.message);
  return thrown.message;
}

test('parseRemoteSource accepts every supported main file URL', () => {
  const key = 'BranchKey0000000000006'; // gitleaks:allow (fake file key of the test)
  const accepted = [
    `https://www.figma.com/design/${key}/Checkout`,
    // Legacy `/file/` (spec-v2 §2.1).
    `https://www.figma.com/file/${key}/Checkout`,
    // The file name is optional, and so is the trailing slash.
    `https://www.figma.com/design/${key}`,
    `https://www.figma.com/design/${key}/`,
    // `node-id` selects what a browser scrolls to; the whole file is compared.
    `https://www.figma.com/design/${key}/Checkout?node-id=12-345&t=abc`,
    // Any figma.com host, and a file name that needs escaping.
    `https://figma.com/design/${key}/Design%20system`,
  ];

  for (const url of accepted) {
    const ref = parseRemoteSource(url);
    assert.deepEqual(
      ref,
      { kind: 'remote', url, fileKey: key },
      `unexpected parse of ${url}`,
    );
  }
});

test('parseRemoteSource reads version-id and nothing else from the query', () => {
  const key = 'BranchKey0000000000006'; // gitleaks:allow (fake file key of the test)
  const url = `https://www.figma.com/design/${key}/Checkout?version-id=987654321&node-id=1-2`;

  assert.deepEqual(parseRemoteSource(url), {
    kind: 'remote',
    url,
    fileKey: key,
    versionId: '987654321',
  });

  // The REST query parameter is `version`; the browser URL is `version-id`, and
  // only that one selects a snapshot.
  assert.deepEqual(
    parseRemoteSource(`https://www.figma.com/design/${key}/Checkout?version=987`),
    { kind: 'remote', url: `https://www.figma.com/design/${key}/Checkout?version=987`, fileKey: key },
  );
});

test('parseRemoteSource rejects every URL that is not a main design file', () => {
  const key = 'BranchKey0000000000006'; // gitleaks:allow (fake file key of the test)
  const rejected = [
    // Not a URL at all, and a relative one.
    ['file-key', 'not a URL'],
    ['/design/abc/Name', 'not a URL'],
    // Scheme and host are part of what the URL shows.
    [`http://www.figma.com/design/${key}/Checkout`, 'unsupported scheme "http"'],
    [`https://figma.com.example.test/design/${key}/x`, 'not a figma.com URL'],
    // Prototype, Community and FigJam board links.
    [`https://www.figma.com/proto/${key}/Checkout`, 'unsupported URL section "/proto"'],
    [
      `https://www.figma.com/community/file/${key}/Kit`,
      'unsupported URL section "/community"',
    ],
    [`https://www.figma.com/board/${key}/Ideas`, 'unsupported URL section "/board"'],
    [`https://www.figma.com/slides/${key}/Deck`, 'unsupported URL section "/slides"'],
    // No main file key at all.
    ['https://www.figma.com/', 'URL has no Figma file path'],
    ['https://www.figma.com/design/', 'URL has no main file key'],
    ['https://www.figma.com/design/not a key/Checkout', 'URL has no main file key'],
    // An empty key segment must not slide the file *name* into the key position:
    // that would spend a request and come back as E_REMOTE_ACCESS, and the bogus
    // key would become the cache key and the file identity.
    ['https://www.figma.com/design//Design-Kit', 'URL has no main file key'],
    ['https://www.figma.com//design/Design-Kit', 'unsupported URL section "/"'],
    // An empty `version-id` selects nothing and is not silently the current one.
    [
      `https://www.figma.com/design/${key}/Checkout?version-id=`,
      'URL has an empty "version-id"',
    ],
  ];

  for (const [url, reason] of rejected) {
    const message = rejects(() => parseRemoteSource(url), 'E_REMOTE_URL');
    assert.ok(
      message.includes(reason),
      `message for ${url} does not state ${JSON.stringify(reason)}: ${message}`,
    );
    // The rejected URL is always named, so the reason can be checked against it.
    assert.ok(message.includes(JSON.stringify(url)), message);
  }
});

test('parseRemoteSource addresses branch URLs by their own key and retains the parent claim', () => {
  const main = 'MainKey123';
  const branch = 'BranchKey456';
  const url = `https://www.figma.com/design/${main}/branch/${branch}/Exploration?version-id=42`;
  assert.deepEqual(parseRemoteSource(url), {
    kind: 'remote',
    url,
    fileKey: branch,
    versionId: '42',
    claimedMainFileKey: main,
  });

  // A file named "branch": `/design/<key>/branch` with nothing after it is the file name of
  // a main file, as in the main CLI (src/url.ts). Only a segment after "branch" makes a branch URL.
  for (const named of [`https://www.figma.com/design/${main}/branch`, `https://www.figma.com/design/${main}/branch/`]) {
    assert.deepEqual(parseRemoteSource(named), { kind: 'remote', url: named, fileKey: main });
  }

  for (const invalid of [
    `https://www.figma.com/design/${main}/branch/not a key`,
    `https://www.figma.com/design/${main}/branch/${branch}/Name/extra`,
  ]) {
    rejects(() => parseRemoteSource(invalid), 'E_REMOTE_URL');
  }
});

test('parseRemoteSource states only what the URL shows', () => {
  // A design URL that is in fact a branch cannot be told apart from a main file
  // here; only the REST response can (spec-v2 §2.1), so this one is accepted and
  // the message never guesses at access, tokens or branches.
  const url = 'https://www.figma.com/design/zZ9YyXx8wW7/Branch-name';
  assert.equal(parseRemoteSource(url).fileKey, 'zZ9YyXx8wW7');

  const message = rejects(
    () => parseRemoteSource('https://www.figma.com/proto/zZ9YyXx8wW7/Flow'),
    'E_REMOTE_URL',
  );
  for (const guess of ['token', 'scope', 'access', 'branch', 'permission']) {
    assert.ok(!message.includes(guess), `message guesses ${guess}: ${message}`);
  }
});

const BEFORE_URL = 'https://www.figma.com/design/aaaaaaaaaaaaaaaaaaaaaa/Before';
const AFTER_URL = 'https://www.figma.com/design/bbbbbbbbbbbbbbbbbbbbbb/After';

test('parseSourceRefs reads the source order as before -> after', () => {
  const both = parseSourceRefs(['--local', 'before.fig', '--remote', AFTER_URL]);
  assert.deepEqual(both.sources, [
    { kind: 'local', path: 'before.fig' },
    { kind: 'remote', url: AFTER_URL, fileKey: 'bbbbbbbbbbbbbbbbbbbbbb' },
  ]);
  assert.deepEqual(
    { from: both.from, to: both.to, listVersions: both.listVersions, exitCode: both.exitCode },
    { from: null, to: null, listVersions: false, exitCode: false },
  );

  // The same two flags in the other order are the other comparison.
  const swapped = parseSourceRefs(['--remote', AFTER_URL, '--local', 'before.fig']);
  assert.deepEqual(
    swapped.sources.map((source) => source.kind),
    ['remote', 'local'],
  );

  // The whole matrix of spec-v2 §1.1 parses.
  const matrix = [
    ['--local', 'a.fig', '--local', 'b.fig'],
    ['--remote', BEFORE_URL, '--remote', AFTER_URL],
    ['--local', 'a.fig', '--remote', AFTER_URL],
    ['--remote', BEFORE_URL, '--local', 'b.fig'],
  ];
  for (const args of matrix) {
    assert.equal(parseSourceRefs(args).sources.length, 2, args.join(' '));
  }
});

test('parseSourceRefs accepts the single-remote forms of the grammar', () => {
  const current = parseSourceRefs(['--remote', BEFORE_URL]);
  assert.equal(current.sources.length, 1);
  assert.deepEqual([current.from, current.to], [null, null]);

  const from = parseSourceRefs(['--remote', BEFORE_URL, '--from', '111']);
  assert.deepEqual([from.from, from.to], ['111', null]);

  const range = parseSourceRefs([
    '--remote',
    BEFORE_URL,
    '--from',
    '111',
    '--to',
    '222',
    '--exit-code',
  ]);
  assert.deepEqual([range.from, range.to, range.exitCode], ['111', '222', true]);

  const list = parseSourceRefs(['--remote', BEFORE_URL, '--list-versions']);
  assert.equal(list.listVersions, true);

  // A pinned URL is a complete source on its own.
  const pinned = parseSourceRefs([
    '--remote',
    `${BEFORE_URL}?version-id=111`,
    '--remote',
    `${AFTER_URL}?version-id=222`,
  ]);
  assert.deepEqual(
    pinned.sources.map((source) => (source.kind === 'remote' ? source.versionId : null)),
    ['111', '222'],
  );
});

test('changelog accepts both comparison forms and rejects version listing', () => {
  assert.equal(parseSourceRefs(['--remote', BEFORE_URL]).changelog, false);
  assert.equal(parseSourceRefs(['--remote', BEFORE_URL, '--changelog']).changelog, true);
  assert.equal(parseSourceRefs(['--local', 'a.fig', '--local', 'b.fig', '--changelog', '--exit-code']).changelog, true);
  assert.throws(() => parseSourceRefs(['--remote', BEFORE_URL, '--list-versions', '--changelog']), /cannot be combined with --changelog/);
});

test('merge review requires two remotes and an explicit pinned base', () => {
  const base = `${BEFORE_URL}?version-id=111`;
  const args = ['--remote', BEFORE_URL, '--remote', AFTER_URL, '--base', base];
  const parsed = parseSourceRefs(args);
  assert.equal(parsed.base.versionId, '111');
  assert.deepEqual(parsed.sources.map(source => source.url), [BEFORE_URL, AFTER_URL]);
  assert.equal(parseSourceRefs(['--remote', BEFORE_URL]).base, null);
  for (const extra of [['--changelog'], ['--list-versions'], ['--from', '111'], ['--to', '222']]) {
    assert.throws(() => parseSourceRefs([...args, ...extra]), /--base cannot be combined/);
  }
  assert.throws(() => parseSourceRefs([...args, '--base', base]), /--base/);
  assert.throws(() => parseSourceRefs(['--remote', BEFORE_URL, '--base', base]), /requires two --remote/);
  assert.throws(() => parseSourceRefs(['--local', 'a.fig', '--remote', AFTER_URL, '--base', base]), /requires two --remote/);
  assert.throws(() => parseSourceRefs(['--remote', BEFORE_URL, '--remote', AFTER_URL, '--base', BEFORE_URL]), /pinned with version-id/);
});

test('parseSourceRefs rejects every combination outside the grammar', () => {
  const rejected = [
    [[], 'expected --local <path> or --remote <url>'],
    // One `--local` is a usage error; one `--remote` is not.
    [['--local', 'only.fig'], 'a single --local is not a comparison'],
    [['--local', ''], '--local requires a path'],
    // More than two sources.
    [
      ['--local', 'a.fig', '--local', 'b.fig', '--local', 'c.fig'],
      'expected at most two sources, got 3',
    ],
    [
      ['--remote', BEFORE_URL, '--remote', AFTER_URL, '--local', 'c.fig'],
      'expected at most two sources, got 3',
    ],
    // `--from`/`--to` need one remote source.
    [['--from', '111'], 'expected --local <path> or --remote <url>'],
    [['--local', 'a.fig', '--from', '111'], 'a single --local is not a comparison'],
    [['--remote', BEFORE_URL, '--to', '222'], '--to requires --from'],
    [
      ['--local', 'a.fig', '--remote', AFTER_URL, '--from', '111'],
      'use "version-id" inside each URL instead',
    ],
    [
      ['--remote', BEFORE_URL, '--remote', AFTER_URL, '--to', '222'],
      'use "version-id" inside each URL instead',
    ],
    // A pinned URL already selects the version.
    [
      ['--remote', `${BEFORE_URL}?version-id=111`, '--from', '222'],
      'cannot be combined with --from or --to',
    ],
    [
      ['--remote', `${BEFORE_URL}?version-id=111`, '--from', '222', '--to', '333'],
      'cannot be combined with --from or --to',
    ],
    // `--list-versions` takes exactly one remote source and nothing else.
    [
      ['--remote', BEFORE_URL, '--remote', AFTER_URL, '--list-versions'],
      '--list-versions reads one --remote source, not two sources',
    ],
    [
      ['--local', 'a.fig', '--remote', AFTER_URL, '--list-versions'],
      '--list-versions reads one --remote source, not two sources',
    ],
    [['--local', 'a.fig', '--list-versions'], '--list-versions requires --remote <url>'],
    [
      ['--remote', BEFORE_URL, '--list-versions', '--from', '111'],
      '--list-versions cannot be combined with --from or --to',
    ],
    [
      ['--remote', BEFORE_URL, '--list-versions', '--to', '222'],
      '--list-versions cannot be combined with --from or --to',
    ],
    [
      ['--remote', BEFORE_URL, '--list-versions', '--exit-code'],
      '--list-versions cannot be combined with --exit-code',
    ],
    // The kind of a source is always visible in the command.
    [['before.fig', 'after.fig'], 'positional path "before.fig" is not supported'],
    [['--local', 'a.fig', 'after.fig'], 'positional path "after.fig" is not supported'],
    // A repeated or empty range flag is never silently the last one.
    [['--remote', BEFORE_URL, '--from', '111', '--from', '222'], '--from is given more than once'],
    [['--remote', BEFORE_URL, '--from', ''], '--from requires a version id'],
    // An unknown option is a usage error rather than a crash.
    [['--remote', BEFORE_URL, '--json'], "Unknown option '--json'"],
    [['--local'], "Option '--local <value>' argument missing"],
  ];

  for (const [args, reason] of rejected) {
    const message = rejects(() => parseSourceRefs(args), 'E_USAGE');
    assert.ok(
      message.includes(reason),
      `${JSON.stringify(args)} states ${JSON.stringify(message)}, expected ${JSON.stringify(reason)}`,
    );
  }
});

test('an unknown option cannot put an escape or a newline on stderr', () => {
  // `parseArgs` quotes the offending argument verbatim, so the message it builds
  // carries whatever argv carried. Spec-v2 §7.2 covers stderr, and this is the
  // one fragment in this module that does not arrive through a URL parser: an
  // 8-bit or 7-bit escape introducer would colour the rest of the diagnostic and
  // a newline would make one record read as two.
  const hostile = `--ev${String.fromCharCode(0x1b)}${String.fromCharCode(0x9b)}il${String.fromCharCode(0x0a)}x`;
  const { code, message } = failure(() => parseSourceRefs([hostile]));

  assert.equal(code, 'E_USAGE');
  assert.ok(message.includes('Unknown option'), message);
  for (const raw of [0x1b, 0x9b, 0x0a, 0x0d]) {
    assert.ok(
      !message.includes(String.fromCharCode(raw)),
      `U+${raw.toString(16).toUpperCase().padStart(4, '0')} reaches the message raw`,
    );
  }
  assert.ok(message.includes('\\u001B'), message);
  assert.ok(message.includes('\\u009B'), message);
  assert.ok(message.includes('\\n'), message);
});

test('parseSourceRefs reports a bad --remote URL as E_REMOTE_URL', () => {
  // A supported combination of flags carrying an unsupported URL is not a usage
  // error: the command is well formed and the URL is the thing that is not.
  rejects(
    () => parseSourceRefs(['--local', 'a.fig', '--remote', 'https://www.figma.com/proto/aaaa/Flow']),
    'E_REMOTE_URL',
  );
});

test('source identity is never equated across namespaces', () => {
  const value = 'BranchKey0000000000006';
  const remote = stableSourceIdentity('figma-main-file', value);
  const local = stableSourceIdentity('local-origin-file', value);

  assert.equal(sameSourceIdentity(remote, remote), true);
  assert.equal(sameSourceIdentity(local, local), true);
  // The same string in two namespaces is two different sources: a saved local
  // copy is an unrelated file on re-import (spec-v2 §3.1).
  assert.equal(sameSourceIdentity(remote, local), false);
  assert.equal(
    sameSourceIdentity(remote, stableSourceIdentity('figma-main-file', `${value}x`)),
    false,
  );
  // No identity is not an identity two sources share.
  assert.equal(sameSourceIdentity(NO_SOURCE_IDENTITY, NO_SOURCE_IDENTITY), false);
  assert.equal(sameSourceIdentity(remote, NO_SOURCE_IDENTITY), false);
});
