import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright-core";
import { engines, launchContext, startServer } from "./launch.js";
import type { Engine, Teardown } from "./launch.js";

export { ready, startServer } from "./launch.js";

/**
 * The engine every browser test runs in, from BUCKETEER_BROWSER (chromium by default). `npm run test:ui` runs the
 * suite once per engine; a missing engine fails its tests rather than skipping them.
 */
export const engine: Engine = (() => {
  const value = process.env.BUCKETEER_BROWSER || "chromium";
  const found = engines.find((name) => name === value);
  if (found) return found;
  throw new Error(`BUCKETEER_BROWSER must be ${engines.slice(0, -1).join(", ")} or ${engines.at(-1)}, not "${value}".`);
})();

/**
 * Tab and Shift+Tab as a keyboard user presses them to reach buttons. On a Mac, Safari's Tab moves only between text
 * fields unless Keyboard navigation is on in System Settings, and Option-Tab reaches buttons too; Playwright's WebKit
 * follows the same setting.
 */
export const tabKeys: { next: string; previous: string } = (() => {
  if (engine !== "webkit" || process.platform !== "darwin") return { next: "Tab", previous: "Shift+Tab" };
  let mode = 0;
  try {
    mode = Number(execFileSync("defaults", ["read", "-g", "AppleKeyboardUIMode"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    // Unset: Keyboard navigation is off.
  }
  return mode & 2 ? { next: "Tab", previous: "Shift+Tab" } : { next: "Alt+Tab", previous: "Alt+Shift+Tab" };
})();

/** A browser context in the test engine, closed with its browser when the test ends (see `launchContext`). */
export function openContext(t: Teardown, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  return launchContext(t, engine, options);
}

export interface App {
  url: string;
  page: Page;
  pageErrors: string[];
  foreignRequests: string[];
}

/**
 * A fresh server and browser page; tracks page errors (uncaught ones and the app's console.error calls) and requests
 * that leave the app's origin. `serverTimeZone`
 * and `browserTimeZone` put the two in different zones; both share the test machine's otherwise. `touch` is a phone
 * with a touch screen. When the test ends the browser closes, then the server stops.
 */
export async function openApp(t: Teardown, options: {
  colorScheme?: "light" | "dark"; width?: number; height?: number; touch?: boolean; reducedMotion?: "reduce" | "no-preference";
  serverTimeZone?: string; browserTimeZone?: string;
} = {}): Promise<App> {
  const context = await openContext(t, {
    colorScheme: options.colorScheme ?? "light",
    viewport: { width: options.width ?? 1280, height: options.height ?? 900 },
    reducedMotion: options.reducedMotion ?? "reduce",
    ...(options.browserTimeZone ? { timezoneId: options.browserTimeZone } : {}),
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const url = await startServer(t, options.serverTimeZone);
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const foreignRequests: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // The app logs a bug it has handled, such as a failed redraw, with console.error. A failed request is logged too,
  // by the browser, but a test that makes one checks the page's response to it instead.
  page.on("console", (message) => {
    if (message.type() !== "error" || message.text().startsWith("Failed to load resource")) return;
    const index = pageErrors.push(`console.error: ${message.text()}`) - 1;
    // Firefox can report just "Error" or "JSHandle@object". Keep the original entry if the page closes first.
    const args = message.args();
    const [arg] = args;
    if (arg && args.length === 1) {
      arg.evaluate((value) => value instanceof Error ? value.toString() : null).then((detail) => {
        if (detail && !message.text().includes(detail)) pageErrors[index] = `console.error: ${detail}`;
      }, () => undefined);
    }
  });
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== url) foreignRequests.push(request.url());
  });
  return { url, page, pageErrors, foreignRequests };
}

/** Fail reads until the route is removed, or return a successful response the page cannot draw. */
export async function failRefresh(page: Page, path: string, failure: "read" | "render"): Promise<void> {
  await page.route(path, (route) => route.fulfill({ status: failure === "read" ? 503 : 200, json: {} }));
}

/** Retries `check` until it passes or `timeout` ms go by, then throws its last failure. */
export async function eventually(check: () => void | Promise<void>, timeout = 5_000): Promise<void> {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((done) => setTimeout(done, 50));
    }
  }
}

/**
 * Whether the page fits its window, with nothing to scroll sideways to. It compares the page's width with the root's
 * `clientWidth`, the window less any scrollbar: with touch emulation Chromium widens `window.innerWidth` to whatever
 * overflows, so a check against that never fails there.
 */
export function noHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
}

export async function seedBudget(url: string, name: string): Promise<string> {
  const response = await fetch(`${url}/api/budgets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
  assert.equal(response.status, 201);
  return ((await response.json()) as { id: string }).id;
}

export const warning = "This is cleared. Changing it changes your Cleared balance.";

export function confirmations(page: Page) {
  const prompts = { messages: [] as string[], accept: false };
  page.on("dialog", async dialog => {
    prompts.messages.push(dialog.message());
    if (prompts.accept) await dialog.accept();
    else await dialog.dismiss();
  });
  return prompts;
}
