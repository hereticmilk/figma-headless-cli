// Location proof for write and gate: fresh each time (no kept location after a move); an
// unknown proof reopens the file once (Slides grid view hides the sidebar).
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { provenLocation } from "../src/location.ts";

function fakePage(seq: string[][]) {
  let i = 0;
  const now = () => seq[Math.min(i, seq.length - 1)] ?? [];
  return {
    next: () => void i++,
    page: {
      getByRole: (role: string) => {
        if (role === "button")
          return { first: () => ({ count: () => Promise.resolve(0), click: () => Promise.resolve() }) };
        return {
          first: () => ({
            count: () => Promise.resolve(now().length > 0 ? 1 : 0),
            getByRole: () => ({ evaluateAll: () => Promise.resolve(now()) }),
            innerText: () => Promise.resolve(""),
          }),
        };
      },
      locator: () => ({
        getByRole: () => ({ evaluateAll: () => Promise.resolve([]) }),
        innerText: () => Promise.resolve(""),
      }),
      waitForTimeout: () => Promise.resolve(),
    },
  };
}

const FOLDER = "https://www.figma.com/files/1000000000000000001/project/111222333";
const OTHER = "https://www.figma.com/files/1000000000000000001/project/111111111";

test("a moved file is seen at the next proof (no kept location)", async () => {
  const f = fakePage([[FOLDER], [OTHER]]);
  const tab = { page: f.page as never };
  assert.deepEqual(await provenLocation(tab, () => Promise.resolve()), { kind: "project", id: "111222333" });
  f.next();
  assert.deepEqual(await provenLocation(tab, () => Promise.resolve()), { kind: "project", id: "111111111" });
});

test("unknown -> one reopen -> proved again; still unknown -> unknown", async () => {
  const f = fakePage([[], [FOLDER]]);
  let reopened = 0;
  assert.deepEqual(await provenLocation({ page: f.page as never }, () => (reopened++, f.next(), Promise.resolve())), {
    kind: "project",
    id: "111222333",
  });
  assert.equal(reopened, 1);
  const g = fakePage([[]]);
  assert.deepEqual(await provenLocation({ page: g.page as never }, () => Promise.resolve()), { kind: "unknown" });
});
