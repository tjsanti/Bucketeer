import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, noHorizontalScroll, openApp, ready, seedBudget } from "./harness.js";

for (const [width, colorScheme, agent, steps] of [
  [390, "light", "iPhone", /Share.*Add to Home Screen.*Open as Web App.*Add/],
  [390, "dark", "Android", /Install and create shortcut.*Add to Home screen.*Install/i],
  [1280, "light", "Macintosh", /Safari.*File.*Add to Dock/],
  [1280, "dark", "Linux", /Install.*browser/i],
] as const) {
  test(`Settings explains installation at ${width}px in ${colorScheme} mode`, async (t) => {
    const { url, page, pageErrors } = await openApp(t, { width, colorScheme });
    await page.addInitScript((agent) => {
      Object.defineProperty(navigator, "userAgent", { value: `Mozilla/5.0 (${agent})` });
      window.addEventListener("beforeinstallprompt", (event) => event.stopImmediatePropagation());
    }, agent);
    await page.goto(url + "/settings");
    await ready(page);
    const text = await page.locator("main").innerText();
    assert.match(text, /Install Bucketeer/);
    assert.match(text, steps);
    assert.ok(await noHorizontalScroll(page));
    assert.deepEqual(pageErrors, []);
  });
}

test("Settings offers the browser prompt only on request and returns to instructions after dismissal", async (t) => {
  const { url, page, pageErrors } = await openApp(t);
  await page.goto(url + "/settings");
  await ready(page);
  const button = page.getByRole("button", { name: "Install Bucketeer" });
  const prompts: string[] = [];
  await page.exposeFunction("showPrompt", () => prompts.push("install"));
  const deferred = await page.evaluate(() => {
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: async () => {
        await (window as unknown as { showPrompt(): Promise<void> }).showPrompt();
        return { outcome: "dismissed" };
      },
    });
    return !window.dispatchEvent(event);
  });
  assert.ok(deferred);
  assert.deepEqual(prompts, []);
  assert.ok(await button.isVisible());
  await button.click();
  await page.getByText(/menu or address bar/).waitFor();
  assert.deepEqual(prompts, ["install"]);
  assert.equal(await button.count(), 0);
  assert.deepEqual(pageErrors, []);
});

for (const mode of ["standalone", "fullscreen", "iOS", "appinstalled"]) {
  test(`Settings hides installation help in an installed app (${mode})`, async (t) => {
    const { url, page } = await openApp(t);
    await page.addInitScript((mode) => {
      if (mode === "iOS") Object.defineProperty(navigator, "standalone", { value: true });
      if (mode === "standalone" || mode === "fullscreen") {
        const match = window.matchMedia.bind(window);
        window.matchMedia = (query) => match(query.startsWith("(display-mode:") ? (query === `(display-mode: ${mode})` ? "all" : "not all") : query);
      }
    }, mode);
    await page.goto(url + "/settings");
    await ready(page);
    if (mode === "appinstalled") await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
    const text = await page.locator("main").innerText();
    assert.match(text, /Backups/);
    assert.doesNotMatch(text, /Install Bucketeer/);
  });
}

// Playwright's headless Firefox hides every scroll bar, so there is nothing to tell apart there.
const skip = engine === "firefox";
for (const { standalone, touch, bar } of [
  { standalone: true, touch: true, bar: false },
  { standalone: true, touch: false, bar: true },
  { standalone: false, touch: true, bar: true },
]) {
  test(`${bar ? "scroll bars show" : "no scroll bar shows"} in ${standalone ? "the installed app" : "a browser"} with ${touch ? "touch" : "a mouse"}`, { skip }, async (t) => {
    const { url, page } = await openApp(t, { width: 390 });
    // No engine here can emulate an installed app, and the touch context hides every scroll bar itself, so the
    // stylesheet's own conditions are answered instead.
    const answer = (yes: boolean) => yes ? "(min-width:0)" : "(max-width:0)";
    await page.route("**/ui/styles.*.css", async (route) => {
      const response = await route.fetch();
      const body = (await response.text())
        .replaceAll(/\(display-mode: ?standalone\)/g, answer(standalone))
        .replaceAll(/\(pointer: ?coarse\)/g, answer(touch));
      await route.fulfill({ response, body });
    });
    const budget = await seedBudget(url, "Home");
    const response = await page.request.post(`${url}/api/budgets/${budget}/accounts`, {
      data: { name: "Checking", type: "checking", startingBalance: 0, startingDate: "2026-01-01" },
    });
    assert.equal(response.status(), 201);
    const { id } = (await response.json()) as { id: string };
    await page.goto(`${url}/budgets/${budget}/accounts/${id}`);
    await ready(page);
    await page.getByRole("button", { name: "New transaction" }).click();
    await page.getByRole("combobox", { name: "Category" }).click();
    await page.locator("dialog[open] .sheet-body .picker").waitFor();
    // Every element agrees, among them the page, the budget menu, the sheet and its category list.
    const hidden = await page.evaluate(() => [...new Set([...document.querySelectorAll("*")].map((node) => getComputedStyle(node).scrollbarWidth === "none"))]);
    assert.deepEqual(hidden, [!bar]);
  });
}

test("Settings explains secure hosting on ordinary HTTP and keeps backups available", async (t) => {
  const { url, page } = await openApp(t);
  // Loopback HTTP normally counts as a secure context.
  await page.addInitScript(() => {
    Object.defineProperty(window, "isSecureContext", { value: false });
    Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
  });
  await page.goto(url + "/settings");
  await ready(page);
  assert.match(await page.locator("main").innerText(), /HTTPS.*browser/);
  assert.match(await page.locator("main").innerText(), /Add to Home Screen/);
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Manual", { exact: true }).waitFor();
});

test("an early fullscreen browser offer stays available until requested and a withdrawn prompt focuses the steps", async t => {
  const { url, page, pageErrors } = await openApp(t);
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    window.matchMedia = query => match(query.startsWith("(display-mode:") ? (query === "(display-mode: fullscreen)" ? "all" : "not all") : query);
  });
  await page.goto(url);
  await ready(page);
  await page.evaluate(() => {
    window.dispatchEvent(Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: () => new Promise((_, reject) => window.addEventListener("withdraw", () => reject(new Error("Withdrawn")))),
    }));
  });
  await page.getByRole("link", { name: "Settings" }).click();
  await ready(page);
  const button = page.getByRole("button", { name: "Install Bucketeer" });
  await button.press("Enter", { timeout: 4000 });
  assert.ok(await button.isDisabled());
  await page.evaluate(() => window.dispatchEvent(new Event("withdraw")));
  await page.getByText(/menu or address bar/).waitFor({ timeout: 3000 });
  assert.match(await page.locator(":focus").innerText(), /menu or address bar/);
  assert.deepEqual(pageErrors, []);
});
