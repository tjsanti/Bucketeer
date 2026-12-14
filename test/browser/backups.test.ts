import assert from "node:assert/strict";
import { test } from "node:test";
import { noHorizontalScroll, openApp, ready, seedBudget } from "./harness.js";

for (const width of [390, 1280]) for (const colorScheme of ["light", "dark"] as const) {
  test(`Settings backs up every budget at ${width}px in ${colorScheme} mode`, async (t) => {
    const { url, page, pageErrors } = await openApp(t, { width, colorScheme });
    await seedBudget(url, "Home");
    await page.goto(url);
    await ready(page);
    const link = page.getByRole("link", { name: "Settings" });
    assert.equal(await link.count(), 1);
    assert.ok(await page.locator(".wordmark span:last-child").evaluate((name) =>
      name.clientHeight <= Math.ceil(parseFloat(getComputedStyle(name).lineHeight))));
    await link.click();
    await page.waitForURL(url + "/settings");
    await page.getByText("No backups yet.").waitFor();
    await page.getByRole("button", { name: "Back up now" }).click();
    await page.getByText("Manual", { exact: true }).waitFor();
    assert.match(await page.locator("main").innerText(), /\d+ bytes/);
    assert.ok(await noHorizontalScroll(page));
    await page.goBack();
    await page.locator("#budget-button").click();
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByText("Manual", { exact: true }).waitFor();
    assert.deepEqual(pageErrors, []);
  });
}

test("a failed backup shows the reason and leaves the list unchanged", async (t) => {
  const { url, page } = await openApp(t);
  await page.goto(url + "/settings");
  await ready(page);
  await page.route("**/api/backups", (route) => route.fulfill({
    status: 500, json: { error: { code: "backup_failed", message: "Permission denied." } },
  }));
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByRole("alert").filter({ hasText: "Permission denied." }).waitFor();
  assert.match(await page.getByRole("alert").innerText(), /Backup failed/);
  assert.equal(await page.getByRole("listitem").count(), 0);
  assert.ok(await page.getByRole("button", { name: "Back up now" }).isEnabled());
});
