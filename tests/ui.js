/* Browser checks for bugs in the page itself. Uses the bundled sample.sql.
 *
 * Needs the app running (default http://127.0.0.1:8811) and Playwright.
 * Usage: node tests/ui.js [baseUrl]
 */
"use strict";

const BASE = process.argv[2] || "http://127.0.0.1:8811";
const PLAYWRIGHT = process.env.PLAYWRIGHT_PATH || "playwright";

const summary = page => page.textContent("#row-summary");

const CHECKS = {
  async "a late search reply never replaces a newer one"(open) {
    const page = await open("#/sample.sql/customers");
    await page.waitForFunction(() => /of/.test(document.getElementById("row-summary").textContent));
    let release, late;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(/[?&]q=a(&|$)/, async route => { await held; await route.continue(); });
    const started = page.waitForRequest(/[?&]q=a(&|$)/);
    await page.fill("#row-filter", "a");
    await started;
    late = page.waitForResponse(/[?&]q=a(&|$)/);
    await page.fill("#row-filter", "zzzz");
    await page.waitForFunction(() => /^0/.test(document.getElementById("row-summary").textContent));
    const newer = await summary(page);
    release();
    await (await late).finished();
    await page.waitForTimeout(300);
    return [await summary(page), newer];
  },

  async "leaving a table drops a search still being typed"(open) {
    const page = await open("#/sample.sql/customers");
    await page.waitForFunction(() => /of/.test(document.getElementById("row-summary").textContent));
    await page.fill("#row-filter", "a");
    await page.click("#btn-back");
    await page.waitForTimeout(700);
    return [await page.getAttribute("body", "data-pane"), "tables"];
  },

  async "a damaged link still starts the page"(open) {
    const page = await open("#/%E0%A4%A");
    await page.waitForSelector(".file");
    return [await page.locator('.file[data-name="sample.sql"]').count(), 1];
  },
};

(async () => {
  const { chromium } = require(PLAYWRIGHT);
  const browser = await chromium.launch();

  const results = await Promise.all(Object.entries(CHECKS).map(async ([name, check]) => {
    const errors = [];
    const open = async hash => {
      const page = await (await browser.newContext()).newPage();
      page.setDefaultTimeout(15000);
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(BASE + "/" + hash);
      return page;
    };
    try {
      const [actual, expected] = await check(open);
      if (actual !== expected) errors.push(`got ${actual}, expected ${expected}`);
    } catch (error) {
      errors.push(error.message);
    }
    console.log(`${errors.length ? "FAIL" : "ok  "} ${name}${errors.length ? ": " + errors.join("; ") : ""}`);
    return errors.length;
  }));

  await browser.close();
  process.exit(results.some(Boolean) ? 1 : 0);
})().catch(error => { console.error("FAILED", error.message); process.exit(1); });
