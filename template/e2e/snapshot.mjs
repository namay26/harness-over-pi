// Prints the accessible content of one page of the app.
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const base = new URL(process.env.BASE_URL);
  const target = new URL(process.argv[2] ?? "/", base);
  if (target.origin !== base.origin) throw new Error("Snapshot must stay on the preview origin.");
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === base.origin ? route.continue() : route.abort();
  });
  const response = await page.goto(target.href);
  await page.waitForLoadState("networkidle");
  console.log(`HTTP ${response?.status()}`);
  console.log(await page.locator("body").ariaSnapshot());
} finally {
  await browser.close();
}
