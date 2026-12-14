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

test("a failure while inserting restored data rolls back the entire replacement", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bucketeer-rollback-"));
  const file = join(directory, "live.sqlite");
  const core = openBucketeer(file);
  t.after(() => {
    core.close();
    rmSync(directory, { recursive: true, force: true });
  });
  core.createBudget({ name: "Original" });
  const backup = core.takeBackup();
  core.createBudget({ name: "Later" });
  const live = core.listBudgets();
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON budgets BEGIN SELECT RAISE(ABORT, 'Cannot insert'); END");
  db.close();
  assert.throws(() => core.restoreBackup(backup.id), /Restore failed.*Cannot insert/);
  assert.deepEqual(core.listBudgets(), live);
});
