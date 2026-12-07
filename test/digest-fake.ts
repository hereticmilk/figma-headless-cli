// Test helper: the answer of a fake page to the digest
// scripts that a version save runs without a REST token (src/version-vars.ts: variables, variables with ids,
// document). A stable answer: the file does not change during the save. Other scripts: undefined.
export function digestAnswer(
  expr: string,
  fileKey: string,
): { fileKey: string; evalMs: number; result: unknown } | undefined {
  const wrap = (result: unknown) => ({ fileKey, evalMs: 1, result });
  if (expr.includes("return await exportDigest()")) return wrap({ digest: "doc" });
  if (expr.includes("variableIdRows(new Map(), true)")) return wrap("ids");
  if (expr.includes("variableRows(await idNames())")) return wrap("vars");
  return undefined;
}
