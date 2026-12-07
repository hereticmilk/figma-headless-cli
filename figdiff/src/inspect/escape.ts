// Spec-v2 §7.2: the one encoding function every fragment taken from a source or
// a remote response passes through before it reaches output — file and version
// labels, scope and layer paths, layer types, text, component properties,
// projected values and diagnostic details alike. One logical record always
// occupies exactly one physical line.
//
// Pure: no filesystem, clock, environment or network. This is the v2 contract
// and deliberately not `escapeControlCharacters` of `src/present/select.ts`,
// which implements the narrower rules of spec §11.1 for the JSON v1 renderers:
// v2 also escapes the backslash (so an escape this function writes cannot be
// forged by a value that merely reads like one), the whole C1 block, and the two
// context-sensitive characters `"` and `/`.
//
// Characters are classified by code point rather than matched by a character
// class, so no control character has to appear literally in this file to be
// escaped by it.

const BACKSLASH = 0x5c;
const QUOTE = 0x22;
const SLASH = 0x2f;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const DELETE = 0x7f;
const C0_END = 0x1f;
const C1_END = 0x9f;

/**
 * LINE SEPARATOR and PARAGRAPH SEPARATOR end a line the way a newline does
 * without being C0 controls; NEL, the third one, is inside the C1 range below.
 */
const LINE_BREAKS: ReadonlySet<number> = new Set([0x2028, 0x2029]);

/**
 * The Unicode bidirectional formatting characters. They do not end a line, they
 * reorder one: a name carrying an override renders with its parts in an order
 * the diff never states, so a reader sees a path, a value or a property that is
 * not the fact the comparison found — the Trojan Source display-spoofing
 * pattern, aimed at a tool whose whole job is stating facts.
 */
const BIDI_CONTROLS: ReadonlySet<number> = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
  0x2067, 0x2068, 0x2069,
]);

export interface SingleLineEscapeOptions {
  /** Inside a quoted path, name or text, where `"` would close the quote. */
  readonly quoted?: boolean | undefined;
  /** Inside one breadcrumb segment, where `/` would invent a path step. */
  readonly segment?: boolean | undefined;
}

/** Uppercase and four digits: every character escaped this way is in the BMP. */
function unicodeEscape(code: number): string {
  return `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
}

function escapeCodePoint(
  code: number,
  character: string,
  options: SingleLineEscapeOptions,
): string {
  // The backslash goes first so the escapes written below stay unambiguous: a
  // rendered `\n` always means a real line break was escaped, never that the
  // value literally held a backslash and an `n`.
  if (code === BACKSLASH) return '\\\\';
  if (code === LINE_FEED) return '\\n';
  if (code === CARRIAGE_RETURN) return '\\r';
  if (code === TAB) return '\\t';
  // The two context-sensitive characters. Outside their context they are
  // ordinary text and are left exactly as they were.
  if (code === QUOTE) return options.quoted === true ? '\\"' : character;
  if (code === SLASH) return options.segment === true ? '\\/' : character;
  if (code <= C0_END) return unicodeEscape(code);
  if (code >= DELETE && code <= C1_END) return unicodeEscape(code);
  if (LINE_BREAKS.has(code) || BIDI_CONTROLS.has(code)) return unicodeEscape(code);
  return character;
}

function escape(fragment: string, options: SingleLineEscapeOptions): string {
  let result = '';
  // Iterating the string yields whole code points, so a surrogate pair stays one
  // character and passes through as itself.
  for (const character of fragment) {
    result += escapeCodePoint(character.codePointAt(0) ?? 0, character, options);
  }
  return result;
}

/**
 * One fragment, made safe to place on a rendered line. Everything outside the
 * escaped groups passes through unchanged and without normalization: two
 * spellings of the same glyph are two different values in Figma, so a renderer
 * that folded them would state a change that did not happen — or hide one that
 * did.
 */
export function escapeSingleLine(
  fragment: string,
  options: SingleLineEscapeOptions = {},
): string {
  return escape(fragment, options);
}

/** A quoted name, path or text, with the quote escaped rather than closing. */
export function quoteSingleLine(fragment: string): string {
  return `"${escape(fragment, { quoted: true })}"`;
}

/**
 * A quoted breadcrumb path (spec-v2 §7.1): each segment escaped as a segment,
 * then joined by a literal `/`. A slash inside a layer name is a legal
 * character, so escaping it per segment is what keeps `A/B` one name instead of
 * two path steps.
 */
export function quoteBreadcrumbPath(segments: readonly string[]): string {
  const path = segments
    .map((segment) => escape(segment, { quoted: true, segment: true }))
    .join('/');
  return `"${path}"`;
}

/**
 * A breadcrumb path with the place of same-name ancestors. The quotes
 * hold only escaped names; a place is printed outside them, after its segment:
 * `"Screen/Card"[1 of 2]"/Label"`. A name that itself ends in "[1 of 2]" stays
 * inside the quotes, so the two texts differ.
 */
export function quoteBreadcrumbPathWithPlaces(
  segments: readonly string[],
  places: readonly ({ readonly index: number; readonly total: number } | null)[] | undefined,
): string {
  if (places === undefined || places.every((place) => place === null)) return quoteBreadcrumbPath(segments);
  let out = '';
  let run: string[] = [];
  segments.forEach((segment, i) => {
    run.push(escape(segment, { quoted: true, segment: true }));
    const place = places[i] ?? null;
    if (place !== null && i < segments.length - 1) {
      out += `"${out === '' ? '' : '/'}${run.join('/')}"[${place.index} of ${place.total}]`;
      run = [];
    }
  });
  if (run.length > 0) out += `"${out === '' ? '' : '/'}${run.join('/')}"`;
  return out;
}
