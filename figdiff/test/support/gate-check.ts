// Validate the captured edit plan and fixture comparisons. Side effects: none.
import type { InspectDiff } from "../../src/inspect/model.ts";

export interface FrameState {
  width: number;
  cornerRadius: number;
}

/**
 * The failures of a comparison. plan null: the same revision (no record at all). Else exactly one record: the gate
 * frame (frameId), changed, with exactly the changed properties width and border-radius from plan.from to plan.to.
 */
export function gateFailures(
  diff: InspectDiff,
  frameId: string,
  plan: { from: FrameState; to: FrameState } | null,
): string[] {
  const f: string[] = [];
  const s = diff.summary;
  const layers = diff.scopes.flatMap((x) => x.layers);
  if (plan === null) {
    if (s.added + s.removed + s.changed + s.indeterminate !== 0 || layers.length !== 0)
      f.push(`expected no change, got ${JSON.stringify(s)}`);
    return f;
  }
  if (s.added !== 0 || s.removed !== 0 || s.indeterminate !== 0 || s.changed !== 1 || layers.length !== 1)
    f.push(`expected one changed layer, got ${JSON.stringify(s)}`);
  const l = layers[0];
  if (l === undefined) return f;
  if (l.kind !== "changed" || l.before?.id !== frameId || l.after?.id !== frameId)
    f.push(`expected the gate frame ${frameId} changed, got ${l.kind} ${l.before?.id ?? "-"} -> ${l.after?.id ?? "-"}`);
  // The planned edit does not move the frame: a move without a property line is still a change.
  if (
    l.before !== null &&
    l.after !== null &&
    (l.before.parentId !== l.after.parentId || JSON.stringify(l.before.path) !== JSON.stringify(l.after.path))
  )
    f.push(
      `expected the gate frame in its place, got a move ${JSON.stringify(l.before.path)} -> ${JSON.stringify(l.after.path)}`,
    );
  // The planned edit keeps the frame a FRAME with its name: a third edit is a failure, not a pass.
  if (l.before !== null && l.after !== null && (l.before.type !== "FRAME" || l.after.type !== "FRAME"))
    f.push(`expected the gate frame to stay a FRAME, got ${l.before.type} -> ${l.after.type}`);
  if (l.before !== null && l.after !== null && l.before.name !== l.after.name)
    f.push(
      `expected the gate frame to keep its name, got ${JSON.stringify(l.before.name)} -> ${JSON.stringify(l.after.name)}`,
    );
  const got = l.properties
    .map((p) =>
      p.group === "projection"
        ? `projection ${p.feature}`
        : `${p.property}: ${p.before.state === "value" ? p.before.value : p.before.state} -> ${p.after.state === "value" ? p.after.value : p.after.state}`,
    )
    .sort();
  const want = [
    `border-radius: ${plan.from.cornerRadius}px -> ${plan.to.cornerRadius}px`,
    `width: ${plan.from.width}px -> ${plan.to.width}px`,
  ];
  if (JSON.stringify(got) !== JSON.stringify(want))
    f.push(`expected properties ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  return f;
}

/**
 * Both checks of one gate: the diff in the snapshot scope (the gate frame), and the diff of the whole scope
 * pages, which must hold the same single change: an extra edit of another layer on the page fails the gate.
 */
export function gateChecks(
  scoped: InspectDiff,
  page: InspectDiff,
  frameId: string,
  plan: { from: FrameState; to: FrameState } | null,
  docs?: [PositionDoc, PositionDoc],
): string[] {
  return [
    ...gateFailures(scoped, frameId, plan),
    ...gateFailures(page, frameId, plan).map((x) => `page: ${x}`),
    ...(docs !== undefined ? positionMoves(docs[0], docs[1], frameId) : []),
  ];
}

/** The part of a page document that positionMoves reads. */
export interface PositionDoc {
  document: unknown;
}

/**
 * Layers whose position (absoluteBoundingBox x, y) differs between the two page documents (the property diff omits moves). The children of
 * the gate frame are not compared: its width change can move them; the gate frame itself is.
 */
export function positionMoves(before: PositionDoc, after: PositionDoc, frameId: string): string[] {
  type N = { id?: unknown; absoluteBoundingBox?: { x?: unknown; y?: unknown }; children?: unknown };
  const pos = (d: PositionDoc): Map<string, string> => {
    const m = new Map<string, string>();
    const walk = (n: N, inGate: boolean): void => {
      if (typeof n.id === "string" && !inGate && n.absoluteBoundingBox !== undefined)
        m.set(n.id, `${String(n.absoluteBoundingBox.x)},${String(n.absoluteBoundingBox.y)}`);
      if (Array.isArray(n.children)) for (const c of n.children as N[]) walk(c, inGate || n.id === frameId);
    };
    walk(d.document as N, false);
    return m;
  };
  const a = pos(before);
  const b = pos(after);
  const out: string[] = [];
  for (const [id, p] of a)
    if (b.has(id) && b.get(id) !== p) out.push(`page: layer ${id} moved from ${p} to ${b.get(id) ?? ""}`);
  return out;
}
