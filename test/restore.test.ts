import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openBucketeer } from "../src/core/index.js";
import { createRegisterDatabase, schemaVersion } from "./fixtures/main-database.js";

test("restoring replaces all budgets and the pre-restore backup undoes it", (t) => {
  const core = openBucketeer(":memory:");
  t.after(() => core.close());
  const original = core.createBudget({ name: "Original" });
  const backup = core.takeBackup();
  core.renameBudget(original.id, { name: "New" });
  core.createBudget({ name: "Second" });
  const before = core.listBudgets();
  const undo = core.restoreBackup(backup.id);
  assert.deepEqual(core.listBudgets(), [original]);
  assert.equal(undo.kind, "pre-restore");
  assert.ok(core.listBackups().backups.some(({ id }) => id === undo.id));
  core.restoreBackup(undo.id);
  assert.deepEqual(core.listBudgets(), before);
});

test("damaged or newer copies explain the refusal and leave the live budget alone", (t) => {
  const core = openBucketeer(":memory:");
  t.after(() => core.close());
  const { folder } = core.listBackups();
  const broken = core.takeBackup().id;
  const future = core.takeBackup().id;
  const newer = future.replace(/-v[^-]+-/, "-v99.0.0-");
  renameSync(join(folder, future + ".sqlite"), join(folder, newer + ".sqlite"));
  const schema = core.takeBackup().id;
  const db = new DatabaseSync(join(folder, schema + ".sqlite"));
  db.exec("PRAGMA user_version=999");
  db.close();
  writeFileSync(join(folder, broken + ".sqlite"), "broken");
  const live = core.createBudget({ name: "Live" });
  for (const id of [broken, newer, schema]) {
    const reason = id === broken ? /integrity/ : /newer/;
    assert.throws(() => core.restoreBackup(id), reason);
    assert.deepEqual(core.listBudgets(), [live]);
  }
});

test("an older backup previews and restores with migrations without changing the original", (t) => {
  const core = openBucketeer(":memory:");
  t.after(() => core.close());
  const { folder } = core.listBackups();
  const id = "pre-upgrade-1760000000000-v0.0.1-s2-b1-12345678-1234-1234-1234-123456789012";
  const file = join(folder, id + ".sqlite");
  createRegisterDatabase(file);
  const preview = core.previewBackup(id);
  assert.deepEqual(preview.budgets, ["Household"]);
  assert.equal(preview.lastTransaction, "2026-11-13");
  assert.equal(core.listBudgets().length, 0);
  core.restoreBackup(id);
  assert.equal(core.openBudget("b1").name, "Household");
  assert.equal(core.takeBackup().schemaVersion, 5);
  assert.equal(schemaVersion(file), 2);
});

test("a blocked file replacement leaves the original writable and available after restart", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bucketeer-rollback-"));
  const file = join(directory, "live.sqlite");
  let core = openBucketeer(file);
  t.after(() => {
    core.close();
    rmSync(directory, { recursive: true, force: true });
  });
  core.createBudget({ name: "Original" });
  const backup = core.takeBackup();
  core.createBudget({ name: "Later" });
  const live = core.listBudgets();
  const db = new DatabaseSync(file);
  db.prepare("SELECT * FROM budgets").all();
  try {
    assert.throws(() => core.restoreBackup(backup.id), /Restore failed/);
    assert.deepEqual(core.listBudgets(), live);
  } finally {
    db.close();
  }
  const added = core.createBudget({ name: "Still writable" });
  core.close();
  core = openBucketeer(file);
  assert.deepEqual(core.listBudgets(), [...live, added]);
});

test("an unusable backup cannot strand the server on a replacement it cannot open", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bucketeer-reopen-"));
  const file = join(directory, "live.sqlite");
  const core = openBucketeer(file);
  t.after(() => {
    core.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const backup = core.takeBackup();
  const db = new DatabaseSync(join(core.listBackups().folder, backup.id + ".sqlite"));
  db.exec("CREATE TRIGGER invalid AFTER INSERT ON budgets BEGIN DELETE FROM missing; END");
  db.close();
  const original = core.createBudget({ name: "Original" });
  assert.throws(() => core.restoreBackup(backup.id), /missing/);
  assert.deepEqual(core.listBackups().backups, [backup]);
  assert.deepEqual(core.listBudgets(), [original]);
  core.createBudget({ name: "After refusal" });
  assert.equal(core.takeBackup().budgetCount, 2);
});
