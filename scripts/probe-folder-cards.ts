// What: live probe for the no-token location proof. Opens the
// test folder page of the user config in a headless Chrome with the profile of the tool home and writes what each file
// card exposes (accessible name, hrefs, data attributes, the ARIA snapshot) to a JSON file. Read only.
// Usage: FIGMA_HEADLESS_CLI_HOME=<state root>/profile-parity node scripts/probe-folder-cards.ts <out.json>
// Side effects: one page load (navigation rate guard of the tool home); writes <out.json>. No daemon may hold the
// profile of that tool home.
import fs from "node:fs";
import { gotoFigma, openSession } from "../src/browser.ts";
import { config } from "../src/config.ts";
import { profileDir } from "../src/paths.ts";

const out = process.argv[2];
if (out === undefined) throw new Error("usage: probe-folder-cards.ts <out.json>");
const url = config().testFolder?.url;
if (url === undefined) throw new Error("the config has no testFolder");
const s = await openSession({ profile: profileDir(), headless: true });
try {
  const page = await s.context.newPage();
  await gotoFigma(page, url, 60_000);
  await page.waitForTimeout(8000);
  const btn = page.getByRole("button", { name: /, (Design|FigJam|Slides|Published) file$/ });
  const n = await btn.count();
  const cards: unknown[] = [];
  for (let i = 0; i < Math.min(n, 4); i++) {
    cards.push(
      await btn.nth(i).evaluate((e) => {
        const attrs = (d: Element) =>
          [...d.attributes]
            .filter((x) => !["class", "style"].includes(x.name))
            .map((x) => `${x.name}=${x.value.slice(0, 120)}`);
        const up: string[][] = [];
        let p: Element | null = e;
        for (let k = 0; k < 8 && p; k++, p = p.parentElement) up.push([p.tagName, ...attrs(p)]);
        const down = [...e.querySelectorAll("*")].map((d) => [d.tagName, ...attrs(d)].join(" ")).slice(0, 40);
        const links = [...(e.closest("[role=listitem], li, div")?.querySelectorAll("a") ?? [])].map((x) => x.href);
        return { up, down, links };
      }),
    );
  }
  const aria = await page
    .locator("main")
    .first()
    .ariaSnapshot()
    .catch((e: unknown) => String(e));
  fs.writeFileSync(
    out,
    JSON.stringify({ url: page.url(), title: await page.title(), cards, aria: aria.slice(0, 20000) }, null, 2),
  );
  console.log(`wrote ${out}: ${cards.length} elements`);
} finally {
  await s.close();
}
