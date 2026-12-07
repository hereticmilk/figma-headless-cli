import assert from 'node:assert/strict';
import test from 'node:test';

import {
  escapeSingleLine,
  quoteBreadcrumbPath,
  quoteSingleLine,
} from '../src/inspect/escape.ts';

// Spec-v2 §7.2. The whole contract is "one logical record, one physical line,
// in the order the comparison states it", so the tests below check the table of
// rules character by character and then sweep the BMP to prove nothing outside
// the table was escaped and nothing inside it was missed.
//
// Characters that end or reorder a line are written as `chr(0x…)` rather than
// pasted in: a literal one in this file would be invisible in a diff, and an
// invisible test input is exactly the thing being defended against.

const chr = (code) => String.fromCodePoint(code);

const BIDI = [
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
  0x2067, 0x2068, 0x2069,
];

/** Everything the rules escape, as code points, for the sweep below. */
function isEscaped(code) {
  return (
    code === 0x5c ||
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    BIDI.includes(code)
  );
}

/** A rendered line may not keep anything that ends or reorders a line. */
function assertSingleLine(text, what) {
  for (const character of text) {
    const code = character.codePointAt(0);
    assert.equal(
      isEscaped(code) && code !== 0x5c,
      false,
      `${what} kept U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
    );
  }
  assert.equal(text.split(/\r\n|[\n\r]/u).length, 1, `${what} spans lines`);
}

test('the named escapes are the four of the rule table', () => {
  assert.equal(escapeSingleLine('a\\b'), String.raw`a\\b`);
  assert.equal(escapeSingleLine('a\nb'), String.raw`a\nb`);
  assert.equal(escapeSingleLine('a\rb'), String.raw`a\rb`);
  assert.equal(escapeSingleLine('a\tb'), String.raw`a\tb`);
  assert.equal(escapeSingleLine('a\r\nb'), String.raw`a\r\nb`);
});

test('the backslash is escaped first, so an escape cannot be forged', () => {
  // A value that literally holds a backslash and an `n` must not render as the
  // escape of a real line break, or a reader cannot tell the two facts apart.
  assert.equal(escapeSingleLine('\\n'), String.raw`\\n`);
  assert.equal(escapeSingleLine('\n'), String.raw`\n`);
  assert.notEqual(escapeSingleLine('\\n'), escapeSingleLine('\n'));
  assert.equal(escapeSingleLine('\\u2028'), String.raw`\\u2028`);
  assert.notEqual(escapeSingleLine('\\u2028'), escapeSingleLine(chr(0x2028)));
});

test('the remaining C0 and C1 controls become uppercase \\uXXXX', () => {
  const cases = [
    [0x00, '\\u0000'],
    [0x01, '\\u0001'],
    // ESC: the first character of every ANSI sequence, which the renderer never
    // emits and never passes through.
    [0x1b, '\\u001B'],
    [0x1f, '\\u001F'],
    [0x7f, '\\u007F'],
    [0x80, '\\u0080'],
    // NEL is a mandatory line break that lives in C1 rather than in C0.
    [0x85, '\\u0085'],
    [0x9f, '\\u009F'],
  ];
  for (const [code, expected] of cases) {
    assert.equal(escapeSingleLine(chr(code)), expected);
    assert.equal(escapeSingleLine(`a${chr(code)}b`), `a${expected}b`);
  }
});

test('the non-C0 line breaks and the bidi controls become uppercase \\uXXXX', () => {
  assert.equal(escapeSingleLine(chr(0x2028)), '\\u2028');
  assert.equal(escapeSingleLine(chr(0x2029)), '\\u2029');
  for (const code of BIDI) {
    const expected = `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    assert.equal(escapeSingleLine(chr(code)), expected);
    assert.equal(expected.length, 6);
  }
});

test('a Trojan Source name renders in the order it is stored', () => {
  // RIGHT-TO-LEFT OVERRIDE reorders the rest of the line without ending it, so
  // a name could otherwise claim on screen to be a file it is not.
  const spoofed = `Card${chr(0x202e)}gnp.exe`;
  const escaped = escapeSingleLine(spoofed);
  assert.equal(escaped, 'Card\\u202Egnp.exe');
  assertSingleLine(escaped, 'a spoofed name');
});

test('the quote is escaped only inside a quoted fragment', () => {
  assert.equal(escapeSingleLine('say "hi"'), 'say "hi"');
  assert.equal(escapeSingleLine('say "hi"', { quoted: true }), String.raw`say \"hi\"`);
  assert.equal(quoteSingleLine('say "hi"'), String.raw`"say \"hi\""`);
  assert.equal(quoteSingleLine(''), '""');
  assert.equal(quoteSingleLine('a\nb'), String.raw`"a\nb"`);
});

test('the slash is escaped only inside a breadcrumb segment', () => {
  assert.equal(escapeSingleLine('a/b'), 'a/b');
  assert.equal(escapeSingleLine('a/b', { segment: true }), String.raw`a\/b`);
  // A slash inside a layer name is a legal character, so escaping it per segment
  // is what keeps `A/B` one name instead of two path steps.
  assert.equal(
    quoteBreadcrumbPath(['Checkout', 'A/B', 'Label']),
    String.raw`"Checkout/A\/B/Label"`,
  );
  assert.equal(quoteBreadcrumbPath([]), '""');
  assert.equal(quoteBreadcrumbPath(['']), '""');
  assert.equal(
    quoteBreadcrumbPath(['Page', 'say "hi"\n']),
    String.raw`"Page/say \"hi\"\n"`,
  );
});

test('the rest of Unicode passes through without normalization', () => {
  // Two spellings of the same glyph are two different values in Figma, so a
  // renderer that folded them would state a change that did not happen.
  const composed = chr(0x00e9);
  const decomposed = `e${chr(0x0301)}`;
  assert.equal(escapeSingleLine(composed), composed);
  assert.equal(escapeSingleLine(decomposed), decomposed);
  assert.notEqual(escapeSingleLine(composed), escapeSingleLine(decomposed));

  const fragments = [
    '🙂',
    'кнопка',
    '中文',
    `a${chr(0x200b)}b`,
    '  spaced  ',
    'plain name',
  ];
  for (const fragment of fragments) {
    assert.equal(escapeSingleLine(fragment), fragment);
  }
});

test('every BMP code point is escaped exactly when the rules say so', () => {
  for (let code = 0; code <= 0xffff; code += 1) {
    // Lone surrogates are not characters; a pair is covered by the emoji above.
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const character = chr(code);
    const escaped = escapeSingleLine(character);
    if (isEscaped(code)) {
      assert.notEqual(escaped, character, `U+${code.toString(16)} was kept raw`);
      assert.match(escaped, /^\\(?:[\\nrt]|u[0-9A-F]{4})$/u);
    } else {
      assert.equal(escaped, character, `U+${code.toString(16)} was rewritten`);
    }
    assertSingleLine(escaped, `U+${code.toString(16)}`);
  }
});

test('the quoted forms keep one fragment on one line too', () => {
  const hostile = `a\nb\rc\td"e/f\\g${chr(0x1b)}[31m${chr(0x202e)}${chr(0x2028)}`;
  for (const rendered of [
    escapeSingleLine(hostile),
    escapeSingleLine(hostile, { quoted: true, segment: true }),
    quoteSingleLine(hostile),
    quoteBreadcrumbPath(['x', hostile, 'y']),
  ]) {
    assertSingleLine(rendered, 'a hostile fragment');
  }
  // The path is exactly the escaped segments joined by a literal separator, so
  // the slash the hostile name carries stays inside its own segment as `\/`.
  const segment = escapeSingleLine(hostile, { quoted: true, segment: true });
  assert.match(segment, /\\\//u);
  assert.equal(quoteBreadcrumbPath(['x', hostile, 'y']), `"x/${segment}/y"`);
});
