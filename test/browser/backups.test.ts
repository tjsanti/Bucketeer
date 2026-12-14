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
  await page.getByLabel("Scheduled backups", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save settings" }).click();
  await page.getByText(/Scheduled backups are off/).waitFor();
  await page.route("**/api/backups", (route) => route.fulfill({
    status: 500, json: { error: { code: "backup_failed", message: "Permission denied." } },
  }));
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByRole("alert").filter({ hasText: "Permission denied." }).waitFor();
  assert.match(await page.getByRole("alert").innerText(), /Backup failed/);
  assert.equal(await page.getByText(/Scheduled backups are off/).count(), 1);
  assert.equal(await page.getByRole("listitem").count(), 0);
  assert.ok(await page.getByRole("button", { name: "Back up now" }).isEnabled());
});

test("Settings saves the schedule and retention and confirms manual deletion", async (t) => {
  const { url, page } = await openApp(t, { width: 390 });
  await page.goto(url + "/settings");
  await ready(page);
  assert.equal(await page.getByLabel("Interval (hours)").count(), 1);
  await page.getByLabel("Interval (hours)").fill("6");
  await page.getByLabel("Daily backups").fill("2");
  await page.getByRole("button", { name: "Save settings" }).click();
  await page.getByText("Extra backups will be removed at the next backup.").waitFor();
  await page.reload();
  await ready(page);
  assert.equal(await page.getByLabel("Interval (hours)").inputValue(), "6");
  assert.equal(await page.getByLabel("Daily backups").inputValue(), "2");
  await page.getByLabel("Scheduled backups", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save settings" }).click();
  await page.getByText(/Scheduled backups are off/).waitFor();
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText(/less than a minute ago/).waitFor();
  const remove = page.getByRole("button", { name: "Delete" });
  page.once("dialog", (dialog) => dialog.dismiss());
  await remove.click();
  assert.equal(await page.getByRole("listitem").count(), 1);
  page.once("dialog", (dialog) => dialog.accept());
  await remove.click();
  await page.getByText("No backups yet.").waitFor();
  assert.ok(await noHorizontalScroll(page));
});

test("the failure banner links to Settings and disappears when scheduling is off", async (t) => {
  const { page, url } = await openApp(t);
  await seedBudget(url, "Home");
  await page.route("**/health", async (route) => {
    const response = await route.fetch();
    const health = await response.json();
    if (health.backups.state !== "off") health.backups.state = "failed";
    await route.fulfill({ response, json: health });
  });
  await page.goto(url);
  await ready(page);
  const warning = page.getByRole("link", { name: /Backup failed/ });
  await warning.waitFor({ timeout: 2000 });
  await warning.click();
  await page.waitForURL(url + "/settings");
  await warning.waitFor();
  await page.getByLabel("Scheduled backups", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save settings" }).click();
  await warning.waitFor({ state: "hidden" });
  await page.getByText(/Scheduled backups are off/).waitFor();
});
