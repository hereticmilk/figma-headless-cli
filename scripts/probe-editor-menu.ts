// What: live probe: opens one file URL in a headless Chrome with the profile of
// the tool home and writes the accessible names of the buttons of the editor (and the ARIA of the main menu after a
// click on a button whose name matches --menu) to a JSON file. Read only (one click on a menu opener, then Escape).
// Usage: FIGMA_HEADLESS_CLI_HOME=<state root>/profile-parity node scripts/probe-editor-menu.ts <file url> <out.json> [menu name regexp] [submenu item]
// Side effects: one page load (navigation rate guard of the tool home); writes <out.json>. No daemon may hold the profile.
import fs from "node:fs";
import { gotoFigma, openSession } from "../src/browser.ts";
import { waitEditorReady } from "../src/figma.ts";
import { profileDir } from "../src/paths.ts";

const [url, out, menu, sub] = process.argv.slice(2);
if (url === undefined || out === undefined)
  throw new Error("usage: probe-editor-menu.ts <url> <out.json> [menu regexp]");
const s = await openSession({ profile: profileDir(), headless: true });
try {
  const page = await s.context.newPage();
  await gotoFigma(page, url, 60_000);
  await waitEditorReady(page, 120_000);
  await page.waitForTimeout(3000);
  const buttons = await page
    .getByRole("button")
    .evaluateAll((els) =>
      els.map((e) => e.getAttribute("aria-label") ?? e.textContent?.trim().slice(0, 60) ?? "").filter(Boolean),
    );
  let menuAria = "";
  if (menu !== undefined) {
    const b = page.getByRole("button", { name: new RegExp(menu) }).first();
    if ((await b.count()) > 0) {
      await b.click();
      await page.waitForTimeout(1200);
      menuAria = await page
        .getByRole("menu")
        .first()
        .ariaSnapshot()
        .catch((e: unknown) => String(e));
      if (sub !== undefined) {
        await page.getByRole("menuitem", { name: sub, exact: true }).first().hover();
        await page.waitForTimeout(1200);
        menuAria = await page
          .getByRole("menu")
          .last()
          .ariaSnapshot()
          .catch((e: unknown) => String(e));
      }
      await page.keyboard.press("Escape");
    }
  }
  fs.writeFileSync(
    out,
    JSON.stringify({ url: page.url().split("?")[0], title: await page.title(), buttons, menuAria }, null, 2),
  );
  console.log(`wrote ${out}: ${buttons.length} buttons`);
} finally {
  await s.close();
}
