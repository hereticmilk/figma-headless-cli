// Canonical ordering and identity of developer properties emitted by the
// contextual Inspect projector.  This is intentionally a projection registry,
// not the JSON-v1 semantic registry: names here are CSS/developer concepts.

import type { InspectKnownGroup } from './model.ts';

export interface InspectPropertyDefinition {
  readonly key: string;
  readonly group: InspectKnownGroup;
  readonly order: number;
}

const definitions = [
  ['display', 'layout'], ['flex-direction', 'layout'], ['flex-wrap', 'layout'],
  ['justify-content', 'layout'], ['align-items', 'layout'], ['align-content', 'layout'], ['gap', 'layout'],
  ['row-gap', 'layout'], ['column-gap', 'layout'], ['padding', 'layout'],
  ['padding-top', 'layout'], ['padding-right', 'layout'],
  ['padding-bottom', 'layout'], ['padding-left', 'layout'],
  ['width', 'layout'], ['height', 'layout'], ['aspect-ratio', 'layout'], ['flex', 'layout'],
  ['align-self', 'layout'],
  ['position', 'position'], ['left', 'position'], ['top', 'position'],
  ['right', 'position'], ['bottom', 'position'],
  ['font-family', 'typography'], ['font-style', 'typography'], ['font-size', 'typography'],
  ['font-weight', 'typography'], ['font-variant-caps', 'typography'], ['font-variant-numeric', 'typography'],
  ['font-feature-settings', 'typography'],
  ['line-height', 'typography'], ['letter-spacing', 'typography'],
  ['text-transform', 'typography'], ['text-decoration', 'typography'], ['text-align', 'typography'],
  ['background', 'style'], ['background-image', 'style'], ['color', 'style'], ['fill', 'style'],
  ['border', 'style'], ['border-top', 'style'], ['border-right', 'style'],
  ['border-bottom', 'style'], ['border-left', 'style'],
  ['border-radius', 'style'], ['border-top-left-radius', 'style'],
  ['border-top-right-radius', 'style'], ['border-bottom-right-radius', 'style'],
  ['border-bottom-left-radius', 'style'], ['box-shadow', 'style'],
  ['filter', 'style'], ['backdrop-filter', 'style'],
  ['opacity', 'style'], ['mix-blend-mode', 'style'], ['visible', 'structure'], ['clip content', 'structure'],
  ['text', 'content'],
] as const satisfies readonly (readonly [string, InspectKnownGroup])[];

const inspectPropertyRegistry: readonly InspectPropertyDefinition[] =
  definitions.map(([key, group], order) => ({ key, group, order }));

const definitionByKey = new Map(
  inspectPropertyRegistry.map((definition) => [definition.key, definition]),
);

export function inspectPropertyDefinition(
  key: string,
): InspectPropertyDefinition | undefined {
  return definitionByKey.get(key);
}
