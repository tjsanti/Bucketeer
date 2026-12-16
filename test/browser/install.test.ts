import assert from "node:assert/strict";
import { test } from "node:test";
import { noHorizontalScroll, openApp, ready } from "./harness.js";

for (const [width, colorScheme, agent, steps] of [
  [390, "light", "iPhone", /Share.*Add to Home Screen.*Open as Web App.*Add/],
  [390, "dark", "Android", /Add to Home screen.*Install/i],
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

for (const mode of ["display-mode", "iOS", "appinstalled"]) {
  test(`Settings hides installation help in an installed app (${mode})`, async (t) => {
    const { url, page } = await openApp(t);
    await page.addInitScript((mode) => {
      if (mode === "iOS") Object.defineProperty(navigator, "standalone", { value: true });
      if (mode === "display-mode") {
        const match = window.matchMedia.bind(window);
        window.matchMedia = (query) => match(query === "(display-mode: standalone)" ? "all" : query);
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

test("Settings explains secure hosting on ordinary HTTP and keeps backups available", async (t) => {
  const { url, page } = await openApp(t);
  // Loopback HTTP normally counts as a secure context.
  await page.addInitScript(() => Object.defineProperty(window, "isSecureContext", { value: false }));
  await page.goto(url + "/settings");
  await ready(page);
  assert.match(await page.locator("main").innerText(), /HTTPS.*browser/);
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Manual", { exact: true }).waitFor();
});
