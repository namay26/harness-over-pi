// Every test imports from here: a console error or a 5xx response on any page fails the test.
import { expect, type Page, test as base } from "@playwright/test";

interface ExpectedHttpError { path: string; status: number; seen: number }

// Match a declared denial only on the current application's origin and exact endpoint.
function matchesError(page: Page, url: string, status: number, expected: ExpectedHttpError): boolean {
  try {
    const target = new URL(url);
    return status >= 400 && status < 500 && status === expected.status && target.pathname === expected.path
      && target.origin === new URL(page.url()).origin;
  } catch { return false; }
}

function watch(page: Page, problems: string[], expected: ExpectedHttpError[]) {
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const status = message.text().match(/^Failed to load resource: the server responded with a status of (4\d\d)\b/);
    if (status && expected.some(item => matchesError(page, message.location().url, Number(status[1]), item))) return;
    problems.push(`console error: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("response", (response) => {
    for (const item of expected) if (matchesError(page, response.url(), response.status(), item)) item.seen++;
    if (response.status() >= 500) problems.push(`${response.status()} from ${response.url()}`);
  });
}

// Reloading while a save or delete is still in flight cancels it, so navigation waits for quiet.
function settleBeforeNavigating(page: Page) {
  let pending = 0;
  page.on("request", () => pending++);
  page.on("requestfinished", () => pending--);
  page.on("requestfailed", () => pending--);
  const settle = async () => {
    for (let quiet = 0, waited = 0; quiet < 3 && waited < 100; waited++) {
      await page.waitForTimeout(100);
      quiet = pending === 0 ? quiet + 1 : 0;
    }
  };
  const reload = page.reload.bind(page);
  const goto = page.goto.bind(page);
  page.reload = async (options) => (await settle(), reload(options));
  page.goto = async (url, options) => (await settle(), goto(url, options));
}

function prepare(page: Page, problems: string[], expected: ExpectedHttpError[]) {
  watch(page, problems, expected);
  settleBeforeNavigating(page);
}

export const test = base.extend<{
  otherPage: Page;
  httpErrors: ExpectedHttpError[];
  expectHttpError: (path: string, status: number) => void;
}>({
  httpErrors: async ({}, use) => {
    const expected: ExpectedHttpError[] = [];
    await use(expected);
    for (const item of expected) expect(item.seen, `Expected exactly one ${item.status} response from ${item.path}`).toBe(1);
  },
  expectHttpError: async ({ httpErrors }, use) => {
    await use((path, status) => {
      if (!/^\/api\//.test(path) || status < 400 || status >= 500) throw new Error("Only an explicit application API 4xx response can be expected.");
      httpErrors.push({ path, status, seen: 0 });
    });
  },
  page: async ({ page, httpErrors }, use) => {
    const problems: string[] = [];
    prepare(page, problems, httpErrors);
    await use(page);
    expect(problems).toEqual([]);
  },
  // A second visitor with separate cookies, for checking that users cannot see each other's data.
  otherPage: async ({ browser, baseURL, httpErrors }, use) => {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    const problems: string[] = [];
    prepare(page, problems, httpErrors);
    await use(page);
    await context.close();
    expect(problems).toEqual([]);
  },
});

export { expect };
