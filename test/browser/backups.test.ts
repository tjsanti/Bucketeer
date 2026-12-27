import assert from "node:assert/strict";
import { test } from "node:test";
import { noHorizontalScroll, openApp, ready, seedBudget, startServer } from "./harness.js";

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
    await ready(page);
    await page.locator("#budget-button").click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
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

for (const width of [390, 1280]) for (const colorScheme of ["light", "dark"] as const) {
  test(`preview and restore at ${width}px in ${colorScheme} mode`, async (t) => {
    const { url, page, pageErrors } = await openApp(t, { width, colorScheme });
    await seedBudget(url, "Home");
    await page.goto(url + "/settings");
    await page.getByRole("button", { name: "Back up now" }).click();
    const preview = page.getByRole("button", { name: "Preview" });
    await preview.waitFor({ timeout: 3000 });
    await seedBudget(url, "Later");
    await preview.click();
    const dialog = page.getByRole("dialog");
    assert.match(await dialog.innerText(), /Home/);
    assert.doesNotMatch(await dialog.innerText(), /Later/);
    assert.match(await dialog.innerText(), /replaces every budget/);
    assert.match(await dialog.innerText(), /pre-restore backup/);
    assert.ok(await noHorizontalScroll(page));
    await dialog.getByRole("button", { name: "Restore" }).click();
    await page.getByText("Pre-restore", { exact: true }).waitFor();
    assert.equal((await (await fetch(url + "/api/budgets")).json()).length, 1);
    assert.deepEqual(pageErrors, []);
  });
}

test("an open tab sees the restore on a refused write and reloads", async (t) => {
  const { page, url } = await openApp(t);
  await page.goto(url + "/settings");
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Manual", { exact: true }).waitFor();
  const other = await page.context().newPage();
  await other.goto(url + "/settings");
  await other.getByRole("button", { name: "Preview" }).click();
  await other.getByRole("button", { name: "Restore" }).click();
  await other.getByText("Pre-restore", { exact: true }).waitFor();
  const reload = page.waitForEvent("load");
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Bucketeer was restored from a backup", { exact: true }).waitFor({ timeout: 3000 });
  await reload;
  await page.getByText("Pre-restore", { exact: true }).waitFor();
  assert.equal(await page.getByText("Manual", { exact: true }).count(), 1);
});

test("a failed preview opens with the reason and no Restore action", async (t) => {
  const { url, page } = await openApp(t);
  await page.goto(url + "/settings");
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.route("**/api/backups/*", (route) => route.fulfill({
    status: 500, json: { error: { code: "backup_failed", message: "This backup needs a newer Bucketeer." } },
  }));
  await page.getByRole("button", { name: "Preview" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/needs a newer Bucketeer/).waitFor({ timeout: 3000 });
  assert.equal(await dialog.getByRole("button", { name: "Restore" }).count(), 0);
});

test("a server restart leaves an unsaved schedule draft intact", async (t) => {
  const { url, page } = await openApp(t);
  const restarted = await startServer(t);
  await page.goto(url + "/settings");
  await page.getByText("No backups yet.").waitFor();
  await page.getByLabel("Interval (hours)").fill("12");
  await page.route("**/api/backups", async (route) => {
    const response = await route.fetch({ url: restarted + "/api/backups" });
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Manual", { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole("alertdialog").count(), 0);
  assert.equal(await page.getByLabel("Interval (hours)").inputValue(), "12");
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

test("Retry refreshes backups without replacing an unfinished schedule", async t => {
  const { url, page } = await openApp(t);
  await page.goto(url + "/settings");
  await ready(page);
  const daily = page.getByLabel("Daily backups");
  await daily.fill("13");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  assert.equal(await daily.inputValue(), "13");
});

test("a slow Retry cannot replace a newer backup", async t => {
  const { page, url } = await openApp(t);
  await page.goto(`${url}/settings`);
  await ready(page);
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  let read = () => {};
  const stale = new Promise<void>(resolve => { read = resolve; });
  await page.route("**/api/backups", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    read();
    await held;
    await route.fulfill({ response });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.getByRole("button", { name: "Retry" }).click();
  await stale;
  await page.getByRole("button", { name: "Back up now" }).click();
  const manual = page.getByText("Manual", { exact: true });
  await manual.waitFor();
  const retried = page.waitForResponse(response => response.url().endsWith("/api/backups"));
  answer();
  await (await retried).finished();
  await page.waitForTimeout(200);
  assert.ok(await manual.isVisible());
});
