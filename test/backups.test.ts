import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openBucketeer } from "../src/core/index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "bucketeer-schedule-"));
  const file = join(root, "live.sqlite");
  let now = Date.parse("2026-01-01T00:00:00Z");
  const open = () => openBucketeer(file, { now: () => new Date(now) });
  let core = open();
  t.after(() => {
    core.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    get core() { return core; },
    advance(hours: number) { now += hours * 3600000; },
    restart(restore?: string) {
      const folder = core.listBackups().folder;
      core.close();
      if (restore) copyFileSync(join(folder, restore + ".sqlite"), file);
      core = open();
    },
  };
}

test("the schedule follows the newest backup and detects changes across restarts and file restores", (t) => {
  const app = fixture(t);
  const home = app.core.createBudget({ name: "Home" });
  const first = app.core.takeBackup();
  app.core.renameBudget(home.id, { name: "Family" });
  app.advance(23);
  app.core.checkBackups();
  assert.deepEqual(app.core.listBackups().backups, [first]);
  app.advance(1);
  app.restart();
  app.core.checkBackups();
  const latest = app.core.listBackups().backups;
  assert.equal(latest[0]?.kind, "scheduled");
  app.advance(48);
  app.restart();
  app.core.checkBackups();
  assert.deepEqual(app.core.listBackups().backups, latest);
  app.restart(first.id);
  app.core.checkBackups();
  assert.equal(app.core.listBackups().backups.length, 3);
});

test("settings outlive the database and Off stops only scheduled backups", (t) => {
  const app = fixture(t);
  assert.deepEqual(app.core.backupSettings(), { intervalHours: 24, daily: 7, weekly: 8 });
  app.core.createBudget({ name: "Home" });
  const first = app.core.takeBackup();
  app.core.updateBackupSettings({ intervalHours: null, daily: 2 });
  app.restart(first.id);
  assert.deepEqual(app.core.backupSettings(), { intervalHours: null, daily: 2, weekly: 8 });
  app.core.createBudget({ name: "More" });
  app.advance(48);
  app.core.checkBackups();
  assert.deepEqual(app.core.listBackups().backups, [first]);
  app.core.takeBackup("pre-restore");
  app.core.updateBackupSettings({ intervalHours: 1 });
  app.core.createBudget({ name: "Another" });
  app.advance(1);
  app.core.checkBackups();
  assert.equal(app.core.listBackups().backups[0]?.kind, "scheduled");
  assert.throws(() => app.core.updateBackupSettings({ daily: -1 }));
});

test("only a successful backup prunes daily and weekly copies, preserving manual and safety copies", (t) => {
  const app = fixture(t);
  const manual = app.core.takeBackup();
  const scheduled = [];
  for (const days of [1, 7, 7, 1, 1]) {
    app.advance(days * 24);
    scheduled.push(app.core.takeBackup("scheduled"));
    app.advance(1);
    app.core.takeBackup("pre-upgrade");
    app.advance(1);
    app.core.takeBackup("pre-restore");
  }
  const before = app.core.listBackups().backups;
  app.core.updateBackupSettings({ daily: 1, weekly: 1 });
  assert.deepEqual(app.core.listBackups().backups, before);
  app.core.takeBackup();
  const kept = app.core.listBackups().backups;
  assert.ok(kept.some((b) => b.id === manual.id));
  assert.deepEqual(kept.filter((b) => b.kind === "scheduled"), [scheduled[4], scheduled[3]]);
  for (const kind of ["pre-upgrade", "pre-restore"]) {
    assert.deepEqual(kept.filter((b) => b.kind === kind), before.filter((b) => b.kind === kind).slice(0, 3));
  }
  app.core.updateBackupSettings({ daily: 0, weekly: 0 });
  app.core.takeBackup();
  assert.deepEqual(app.core.listBackups().backups.filter((b) => b.kind === "scheduled"), [scheduled[4]]);
});

test("a missed backup is overdue, a failed attempt stays visible until success, and Off suppresses warnings", (t) => {
  const { core, advance } = fixture(t);
  core.createBudget({ name: "Home" });
  core.takeBackup("scheduled");
  advance(24);
  core.takeBackup("scheduled");
  core.updateBackupSettings({ daily: 1, weekly: 0 });
  advance(24);
  assert.equal(core.health().backups.overdue, false);
  core.createBudget({ name: "Work" });
  assert.equal(core.health().backups.state, "ok");
  advance(3 / 60);
  assert.ok(core.health().backups.overdue);
  const { folder, backups } = core.listBackups();
  renameSync(folder, folder + "-saved");
  writeFileSync(folder, "blocked");
  core.checkBackups();
  assert.equal(core.health().status, "ok");
  assert.equal(core.health().backups.state, "failed");
  assert.ok(core.health().backups.lastFailure);
  rmSync(folder);
  renameSync(folder + "-saved", folder);
  assert.deepEqual(core.listBackups().backups, backups);
  core.updateBackupSettings({ intervalHours: null });
  assert.equal(core.health().backups.state, "off");
  core.updateBackupSettings({ intervalHours: 24 });
  const [saved] = core.listBackups().backups;
  assert.ok(saved);
  assert.equal(saved.kind, "scheduled");
  assert.equal(core.health().backups.state, "ok");
  assert.equal(core.health().backups.lastSuccess, saved.takenAt);
  assert.deepEqual(core.listBackups().backups, [saved]);
});

test("copies made at the same clock tick keep the most recent safety backup", (t) => {
  const { core } = fixture(t);
  const copies = Array.from({ length: 8 }, () => core.takeBackup("pre-restore"));
  assert.deepEqual(core.listBackups().backups, copies.slice(-3).reverse());
  assert.throws(() => core.deleteBackup(copies.at(-1)!.id));
});

test("a restore after a restart and clock rollback still returns a usable undo", (t) => {
  const app = fixture(t);
  const empty = app.core.takeBackup();
  app.advance(24);
  for (let i = 0; i < 3; i++) app.core.restoreBackup(empty.id);
  const live = app.core.createBudget({ name: "Live" });
  app.advance(-12);
  app.restart();
  const undo = app.core.restoreBackup(empty.id);
  app.restart();
  app.core.restoreBackup(undo.id);
  assert.deepEqual(app.core.listBudgets(), [live]);
});

test("daily and Monday weekly retention follow the server calendar through spring forward", (t) => {
  let now = new Date("2026-03-08T07:30Z");
  const core = openBucketeer(":memory:", { now: () => now, timeZone: "America/Los_Angeles" });
  t.after(() => core.close());
  const saturday = core.takeBackup("scheduled");
  now = new Date("2026-03-08T08:30Z");
  core.takeBackup("scheduled");
  now = new Date("2026-03-09T06:30Z");
  const sunday = core.takeBackup("scheduled");
  assert.deepEqual(core.listBackups().backups, [sunday, saturday]);
  core.updateBackupSettings({ daily: 0, weekly: 2 });
  now = new Date("2026-03-09T07:30Z");
  const monday = core.takeBackup("scheduled");
  assert.deepEqual(core.listBackups().backups, [monday, sunday]);
});

test("repairing folder permissions clears a startup warning without taking a backup", (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") return t.skip("Requires POSIX permissions for a non-root user.");
  const app = fixture(t);
  const { folder } = app.core.listBackups();
  mkdirSync(folder, { mode: 0o500 });
  app.restart();
  assert.equal(app.core.health().backups.state, "failed");
  assert.equal(app.core.health().backups.lastFailure, null);
  assert.equal(app.core.listBackups().lastError, null);
  chmodSync(folder, 0o700);
  assert.equal(app.core.health().backups.state, "ok");
  assert.equal(app.core.health().backups.error, null);
  assert.deepEqual(app.core.listBackups().backups, []);
});

test("enabling or shortening the interval catches up before reporting status", (t) => {
  const app = fixture(t);
  app.core.takeBackup();
  app.core.createBudget({ name: "Household" });
  app.advance(5);
  app.core.updateBackupSettings({ intervalHours: 1 });
  assert.equal(app.core.health().backups.state, "ok");
  assert.equal(app.core.listBackups().backups[0]?.budgetCount, 1);
  app.core.updateBackupSettings({ intervalHours: null });
  app.core.createBudget({ name: "Work" });
  app.advance(5);
  app.core.updateBackupSettings({ intervalHours: 1 });
  assert.equal(app.core.listBackups().backups[0]?.budgetCount, 2);
});
