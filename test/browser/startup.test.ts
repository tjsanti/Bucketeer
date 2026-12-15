import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBucketeer } from "../../src/core/index.js";
import { createRegisterDatabase } from "../fixtures/main-database.js";
import { noHorizontalScroll, openContext, startServer } from "./harness.js";

for (const width of [390, 1280]) for (const colorScheme of ["light", "dark"] as const) {
  test(`startup screens at ${width}px in ${colorScheme} mode`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "bucketeer-startup-"));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const file = join(root, "live.sqlite");
    const core = openBucketeer(file);
    core.createBudget({ name: "Saved" });
    core.takeBackup();
    core.close();
    rmSync(file);
    const context = await openContext(t, { viewport: { width, height: 844 }, colorScheme });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(await startServer(t, undefined, file) + "/settings");
    await page.getByRole("heading", { name: "Recovery" }).waitFor();
    assert.ok(await noHorizontalScroll(page));
    await page.getByRole("button", { name: "Start empty" }).click();
    const empty = page.getByRole("dialog");
    await empty.getByRole("button", { name: "Start empty" }).click();
    await empty.locator('input[aria-invalid="true"]:focus').waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Preview" }).click();
    await page.getByText("Saved", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Restore" }).click();
    await page.locator("#budget-button").filter({ hasText: "Saved" }).waitFor();

    const upgrade = join(root, "upgrade");
    mkdirSync(upgrade);
    const older = join(upgrade, "older.sqlite");
    createRegisterDatabase(older);
    writeFileSync(join(upgrade, "backups"), "blocked");
    writeFileSync(older + ".backups", "blocked");
    await page.goto(await startServer(t, undefined, older));
    await page.getByRole("heading", { name: "Upgrade waiting" }).waitFor();
    assert.ok(await noHorizontalScroll(page));
    await page.getByRole("button", { name: "Upgrade without a backup" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Upgrade without a backup" }).click();
    await dialog.locator('input[aria-invalid="true"]:focus').waitFor();
    await dialog.getByRole("textbox").fill("UPGRADE");
    await dialog.getByRole("button", { name: "Upgrade without a backup" }).click();
    await page.locator("#budget-button").filter({ hasText: "Household" }).waitFor();
  });
}

test("a fallback backup is visible from the failure banner and can be previewed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bucketeer-fallback-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "live.sqlite");
  createRegisterDatabase(file);
  writeFileSync(join(root, "backups"), "blocked");
  const page = await (await openContext(t)).newPage();
  page.setDefaultTimeout(3000);
  const url = await startServer(t, undefined, file);
  rmSync(join(root, "backups"));
  const settings = await page.request.patch(url + "/api/backups/settings", { data: { intervalHours: null } });
  assert.ok(settings.ok());
  await page.goto(url);
  await page.getByRole("link", { name: /Backup failed/ }).click();
  await page.getByText("Pre-upgrade (beside database)").waitFor();
  await page.getByRole("button", { name: "Preview" }).click();
  await page.getByRole("dialog").getByText("Household").waitFor();
});

test("Settings identifies the preserved files separately from usable backups", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bucketeer-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "live.sqlite");
  const core = openBucketeer(file);
  core.createBudget({ name: "Saved" });
  core.takeBackup();
  core.close();
  writeFileSync(file, "damaged");
  const page = await (await openContext(t, { viewport: { width: 390, height: 844 } })).newPage();
  const url = await startServer(t, undefined, file);
  await page.goto(url);
  await page.getByRole("button", { name: "Preview" }).click();
  await page.getByRole("button", { name: "Restore" }).click();
  await page.locator("#budget-button").filter({ hasText: "Saved" }).waitFor();
  await page.goto(url + "/settings");
  await page.getByRole("heading", { name: "Preserved files" }).waitFor();
  const archive = page.getByRole("listitem").filter({ hasText: /pre-restore-/ });
  assert.ok((await archive.innerText()).includes(root));
  assert.equal(await archive.getByRole("button").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Preview" }).count(), 1);
  assert.ok(await noHorizontalScroll(page));
});
