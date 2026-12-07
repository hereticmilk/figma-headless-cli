// What: checks the MCP App views of figma-headless-cli in an app host: the official MCP Inspector web client (it hosts
// ui:// views in a sandbox iframe, @modelcontextprotocol/ext-apps). The Inspector must already run with this MCP
// server over stdio, for example (Inspector 2.15.0 in a cache folder):
//   HOST=127.0.0.1 CLIENT_PORT=6274 MCP_SANDBOX_PORT=6275 MCP_AUTO_OPEN_ENABLED=false MCP_INSPECTOR_API_TOKEN=<token> \
//   node <inspector>/clients/launcher/build/index.js --web -e FIGMA_TOOLSETS=all node bin/figma-headless-cli-mcp
// The script drives the page with headless Google Chrome (playwright-core): connect, call figma_navigate on the design
// URL in the Tools tab (the app tools read the file of the caller), then in the Apps tab open each app tool, wait for
// the view, and save a screenshot and the text of the view.
// Usage: MCP_INSPECTOR_API_TOKEN=<token> node compat/scripts/inspector-app-check.ts <design url> <out folder> [--explore]
//   The token comes from the environment because other local users can read process arguments.
//   --explore: only print the data-testid elements and the buttons of the page after the connect (no tool call).
// Side effects: the MCP server uses the figma-headless-cli daemon (starts it if needed); figma_navigate opens the file;
// writes PNG and JSON files into <out folder>.
import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright-core";

const token = process.env["MCP_INSPECTOR_API_TOKEN"] ?? "";
const [url = "", out = ""] = process.argv.slice(2).filter((a) => a !== "--explore");
const explore = process.argv.includes("--explore");
if (token === "" || url === "" || out === "")
  throw new Error(
    "usage: MCP_INSPECTOR_API_TOKEN=<token> inspector-app-check.ts <design url> <out folder> [--explore]",
  );
fs.mkdirSync(out, { recursive: true });
const base = "http://127.0.0.1:6274";

async function dump(page: Page, name: string): Promise<void> {
  const ids = await page.evaluate(() =>
    [...document.querySelectorAll("[data-testid], button, [role=tab]")].map((e) => ({
      tag: e.tagName,
      testid: e.getAttribute("data-testid"),
      role: e.getAttribute("role"),
      text: (e.textContent ?? "").trim().slice(0, 60),
      status: e.getAttribute("data-status") ?? e.getAttribute("data-app-status"),
    })),
  );
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(ids, null, 1));
  await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });
  console.log(`${name}: ${ids.length} elements`);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const logs: string[] = [];
  page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
  await page.goto(`${base}/?MCP_INSPECTOR_API_TOKEN=${token}`);
  await page.waitForTimeout(3000);
  await dump(page, "01-start");
  // The server card has one switch (Disconnected/Connected).
  await page.locator("input[type=checkbox], [role=switch]").first().click({ force: true });
  await page.waitForSelector('[data-testid="connection-status"][data-status="connected"]', { timeout: 120_000 });
  await page.waitForTimeout(2000);
  await dump(page, "02-connected");
  if (explore) {
    await page.getByText("Apps", { exact: true }).first().click();
    await page.waitForTimeout(2000);
    await dump(page, "03-apps");
    await page.getByText("Tools", { exact: true }).first().click();
    await page.waitForTimeout(2000);
    await dump(page, "04-tools");
    await page
      .getByRole("button", { name: /^figma_navigate/ })
      .first()
      .click();
    await page.waitForTimeout(1500);
    await dump(page, "05-navigate-form");
    fs.writeFileSync(path.join(out, "console.txt"), logs.join("\n"));
    process.exit(0);
  }
  // Tools tab: figma_navigate { url } (one page load of the file in the daemon).
  await page.getByText("Tools", { exact: true }).first().click();
  await page
    .getByRole("button", { name: /^figma_navigate$/ })
    .first()
    .click();
  await page
    .getByText("Figma file URL.", { exact: true })
    .locator("xpath=following::*[self::textarea or self::input][1]")
    .fill(url);
  await page.getByRole("button", { name: "Execute Tool", exact: true }).click();
  await page.waitForTimeout(1000);
  const navOk = await page
    .waitForFunction(() => /Tool Result|"fileKey"|Success/i.test(document.body.innerText), undefined, {
      timeout: 180_000,
    })
    .then(() => true)
    .catch(() => false);
  await dump(page, "10-navigate-result");
  const result: Record<string, unknown> = { navigate: navOk };
  for (const app of ["figma_audit_design_system"]) {
    // the Token Browser is NOT_SUPPORTED
    await page.getByText("Apps", { exact: true }).first().click();
    await page
      .getByRole("button", { name: new RegExp(`^${app}`) })
      .first()
      .click();
    await page.waitForTimeout(1000);
    await dump(page, `20-${app}-form`);
    const open = page.locator('[data-testid="open-app"]');
    if ((await open.count()) === 0) {
      result[app] = { status: "no open-app button" };
      continue;
    }
    await open.first().click();
    const status = await page
      .waitForSelector('[data-app-status="ready"], [data-app-status="error"]', { timeout: 180_000 })
      .then((e) => e.getAttribute("data-app-status"))
      .catch(() => "timeout");
    // The view fills in after its own tool calls (the dashboard: about 15 s): wait up to 120 s for a view text
    // without "Analyzing" / "Loading".
    const viewText = async (): Promise<string> => {
      let t = "";
      for (const f of page.frames())
        if (f !== page.mainFrame()) t += await f.evaluate(() => document.body?.innerText ?? "").catch(() => "");
      return t;
    };
    for (let i = 0; i < 60; i++) {
      const t = await viewText();
      if (t.trim() !== "" && !/Analyzing|Loading/i.test(t)) break;
      await page.waitForTimeout(2000);
    }
    await page.locator('[data-testid="apps-form"]').screenshot({ path: path.join(out, `30-${app}-view.png`) });
    // The text of the view (sandbox iframe, possibly nested).
    const texts: string[] = [];
    for (const f of page.frames())
      if (f !== page.mainFrame())
        texts.push(
          `${f.url().slice(0, 80)}: ${(await f.evaluate(() => document.body?.innerText ?? "").catch(() => "")).slice(0, 2000)}`,
        );
    const err = await page
      .locator("[data-app-status]")
      .first()
      .getAttribute("data-error-message")
      .catch(() => null);
    result[app] = { status, error: err, frames: texts };
    await dump(page, `31-${app}-after`);
  }
  fs.writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
  fs.writeFileSync(path.join(out, "console.txt"), logs.join("\n"));
  console.log(JSON.stringify(result, null, 1).slice(0, 3000));
} finally {
  await browser.close();
}
