// Effect aliases belong to one effect member, not to an entire CSS declaration.
import { ABSENT, availableValue, compareCodePoints, isWebVariableSyntax, type AvailableValue, type NormalizedNode } from '../normalize/model.ts';
import type { ProjectedVariable } from './project.ts';

function effectIndices(node: NormalizedNode, property: string): readonly number[] {
  const input = node.inspectInput.effects;
  if (input.state !== 'value') return [];
  return input.value.flatMap((effect, index) => {
    if (!effect.visible) return [];
    const shadow = effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow';
    const belongs = property === 'box-shadow' ? node.type !== 'GROUP' && shadow
      : property === 'filter' ? effect.kind === 'layer-blur' || node.type === 'GROUP' && shadow
        : property === 'backdrop-filter' && effect.kind === 'background-blur';
    return belongs ? [index] : [];
  });
}

export function effectVariables(node: NormalizedNode, property: string): AvailableValue<readonly ProjectedVariable[]> {
  const bindings = node.inspectInput.boundVariables;
  if (bindings.state !== 'value') return bindings;
  const indices = effectIndices(node, property);
  const refs = bindings.value.filter(binding => {
    if (binding.field !== 'effects') return false;
    const precise = /^effect\[(\d+)\]\./u.exec(binding.target);
    // Aggregate aliases cannot identify their member; keep their uncertainty.
    return precise === null || indices.includes(Number(precise[1]));
  }).map(binding => ({
    // The target names the place among the effects of this declaration, not in the whole list: a hidden effect moved
    // in the list is not a token change (rule 1).
    target: binding.target.replace(/^effect\[(\d+)\]/u, (_whole, index: string) => `effect[${indices.indexOf(Number(index))}]`),
    variableId: binding.variableId, webSyntax: binding.name,
  }))
    .sort((a, b) => compareCodePoints(a.target, b.target) || compareCodePoints(a.variableId, b.variableId));
  return refs.length === 0 ? ABSENT : availableValue(refs);
}

function splitCss(value: string, separator: ',' | ' '): string[] | null {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === '(') depth++;
    else if (char === ')') {
      if (--depth < 0) return null;
    } else if (char === separator && depth === 0) {
      const part = value.slice(start, index).trim();
      if (part !== '') parts.push(part);
      else if (separator === ',') return null;
      start = index + 1;
    }
  }
  if (depth !== 0) return null;
  const last = value.slice(start).trim();
  if (last === '') return null;
  parts.push(last);
  return parts;
}

/** Input CSS comes from this projector; color function commas stay intact. */
export function renderEffectVariables(
  node: NormalizedNode | null, property: string, value: string, references: readonly ProjectedVariable[],
): AvailableValue<string> {
  const unknown: AvailableValue<string> = { state: 'unavailable', reason: 'unsupported-projection' };
  if (node === null) return unknown;
  const indices = effectIndices(node, property);
  const parts = splitCss(value, property === 'box-shadow' ? ',' : ' ');
  if (parts === null || parts.length !== indices.length) return unknown;
  for (const reference of [...references].reverse()) {
    const match = /^effect\[(\d+)\]\.(color|radius|spread|offsetX|offsetY)$/u.exec(reference.target);
    if (match === null || reference.webSyntax === null || !isWebVariableSyntax(reference.webSyntax)) return unknown;
    // effectVariables numbers the target by its place among the effects of this declaration.
    const index = Number(match[1]);
    if (index >= indices.length) return unknown;
    const member = match[2]!;
    if (property === 'box-shadow') {
      const tokens = splitCss(parts[index]!, ' ');
      if (tokens === null) return unknown;
      const inset = tokens[0] === 'inset' ? 1 : 0;
      if (tokens.length !== 5 + inset) return unknown;
      const position = ['offsetX', 'offsetY', 'radius', 'spread', 'color'].indexOf(member) + inset;
      tokens[position] = `var(${reference.webSyntax}, ${tokens[position]})`;
      parts[index] = tokens.join(' ');
    } else {
      // Authored blur radii are twice the captured CSS blur() value. Applying
      // a full-radius token directly would change the effect. No recorded
      // bound-blur CSS proves its scaled syntax yet, so retain uncertainty.
      const dropShadow = /^drop-shadow\((.*)\)$/u.exec(parts[index]!);
      if (dropShadow === null || member === 'spread') return unknown;
      const tokens = splitCss(dropShadow[1]!, ' ');
      if (tokens === null || tokens.length !== 4) return unknown;
      const position = ['offsetX', 'offsetY', 'radius', 'color'].indexOf(member);
      if (position === -1) return unknown;
      tokens[position] = `var(${reference.webSyntax}, ${tokens[position]})`;
      parts[index] = `drop-shadow(${tokens.join(' ')})`;
    }
  }
  return availableValue(parts.join(property === 'box-shadow' ? ', ' : ' '));
}

/**
 * One resolved declaration with its proven token references in WEB syntax,
 * each attached to the constituent it is bound to. Every reference must
 * already carry valid syntax; the caller decides when a wrapper is shown.
 */
export function renderTokenValue(
  node: NormalizedNode | null, key: string, value: string, references: readonly ProjectedVariable[],
): AvailableValue<string> {
  if (['box-shadow', 'filter', 'backdrop-filter'].includes(key)) {
    return renderEffectVariables(node, key, value, references);
  }
  // Attach each reference to its own border constituent, including dashes.
  const border = /^(\S+) (solid|dashed) (.+)$/u.exec(value);
  if (border !== null && key.startsWith('border')) {
    let width = border[1]!;
    const style = border[2]!;
    let paint = border[3]!;
    for (const reference of references) {
      const syntax = reference.webSyntax!;
      if (reference.target === 'paint' || reference.target.startsWith('paint[')) {
        paint = `var(${syntax}, ${paint})`;
      }
      else if (reference.target === 'weight' || reference.target.startsWith('weight.')) width = `var(${syntax}, ${width})`;
    }
    return availableValue(`${width} ${style} ${paint}`);
  }
  return availableValue([...references].reverse().reduce(
    (fallback, reference) => `var(${reference.webSyntax!}, ${fallback})`,
    value,
  ));
}
