import type { AvailableValue } from '../normalize/model.ts';
import { FigDiffError } from '../errors.ts';
import { escapeSingleLine, quoteSingleLine } from './escape.ts';
import type { InspectOrderLabel } from './model.ts';

function formatOrder(payload: string): string {
  const invalid = () => new FigDiffError('E_PROJECT', 'Inspect child order has an invalid semantic label payload');
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { throw invalid(); }
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!Array.isArray(parsed) || !parsed.every(label => {
    if (!record(label) || Object.keys(label).sort().join(',') !== 'name,occurrence' ||
        label.name !== null && typeof label.name !== 'string') return false;
    const occurrence = label.occurrence;
    return occurrence === null || record(occurrence) &&
      Object.keys(occurrence).sort().join(',') === 'index,total' &&
      typeof occurrence.index === 'number' && Number.isSafeInteger(occurrence.index) && occurrence.index >= 1 &&
      typeof occurrence.total === 'number' && Number.isSafeInteger(occurrence.total) && occurrence.total >= 2 &&
      occurrence.index <= occurrence.total;
  })) throw invalid();
  return (parsed as InspectOrderLabel[]).map(label => {
    const name = label.name === null ? '<unnamed>' : quoteSingleLine(label.name);
    return `${name}${label.occurrence === null ? '' : ` [${label.occurrence.index}/${label.occurrence.total}]`}`;
  }).join(' -> ') || '(empty)';
}

/** Human-readable states shared by all semantic text views. */
export function formatInspectValue(input: AvailableValue<string>, syntax: 'css' | 'quoted' | 'boolean' | 'order'): string {
  if (input.state === 'absent') return 'absent';
  if (input.state === 'unavailable') {
    const reasons = {
      'not-in-source-format': 'not provided by source',
      'unresolved-variable': 'variable name unavailable',
      'unknown-color-profile': 'color profile unavailable',
      'unsupported-projection': 'needs manual review',
    };
    return reasons[input.reason];
  }
  return syntax === 'order' ? formatOrder(input.value)
    : syntax === 'quoted' ? quoteSingleLine(input.value) : escapeSingleLine(input.value);
}

/** Remove float32 storage noise only when the decimal round-trips exactly. */
export function formatCssNumber(input: number): string {
  if (Math.fround(input) === input) {
    for (let precision = 1; precision <= 9; precision += 1) {
      const candidate = Number(input.toPrecision(precision));
      if (Math.fround(candidate) === input) return String(candidate);
    }
  }
  return String(input);
}

/** REST percentages may be a stored float32 multiplier scaled by 100. */
export function formatCssPercentage(input: number): string {
  const multiplier = input / 100;
  return Math.fround(multiplier) === multiplier
    ? formatCssNumber(Number(formatCssNumber(multiplier)) * 100)
    : formatCssNumber(input);
}

/** REST tracking can be a float32 percentage multiplied by the font size. */
export function formatCssTracking(pixels: number, fontSize: number): string {
  const percentage = pixels / fontSize * 100;
  // Require an exact reconstruction of the source arithmetic. Other double
  // values keep their precision; adjacent stored percentages remain distinct.
  if (Number.isFinite(percentage) && Math.fround(percentage) === percentage &&
      percentage / 100 * fontSize === pixels) {
    return formatCssNumber(Number(formatCssNumber(percentage)) * Number(formatCssNumber(fontSize)) / 100);
  }
  return formatCssNumber(pixels);
}
