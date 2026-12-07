import { availableValue, unavailableValue, type AvailableValue, type ColorProfile, type Rgba } from '../normalize/model.ts';
import { formatCssNumber } from './format.ts';
import { FigDiffError } from '../errors.ts';

/** RGB channels only become a CSS color when their color space is known. */
export function cssColor(input: Rgba, profile: AvailableValue<ColorProfile> | undefined): AvailableValue<string> {
  if (profile?.state !== 'value') return unavailableValue('unknown-color-profile');
  if (profile.value !== 'srgb' && profile.value !== 'display-p3') {
    throw new FigDiffError('E_PROJECT', 'Inspect color profile must be srgb or display-p3');
  }
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const alpha = clamp(input.a);
  if (profile.value === 'display-p3') {
    // Match the precision of the recorded Inspect declaration. This is CSS
    // presentation precision, not conversion of P3 channels into sRGB.
    const channel = (value: number) => String(Number(clamp(value).toFixed(4)));
    return availableValue(`color(display-p3 ${channel(input.r)} ${channel(input.g)} ${channel(input.b)}${alpha === 1 ? '' : ` / ${alpha.toFixed(2)}`})`);
  }
  const component = (value: number) => Math.round(clamp(value) * 255).toString(16).padStart(2, '0');
  return availableValue(alpha === 1
    ? `#${component(input.r)}${component(input.g)}${component(input.b)}`
    : `rgba(${Math.round(clamp(input.r) * 255)}, ${Math.round(clamp(input.g) * 255)}, ${Math.round(clamp(input.b) * 255)}, ${formatCssNumber(alpha)})`);
}
