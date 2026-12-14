import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDatabase } from "../src/core/database.js";
import { openBucketeer } from "../src/core/index.js";
import { LATEST_VERSION, migrate, versionOf } from "../src/core/migrations.js";
import { createMainDatabase, createRegisterDatabase, schemaVersion } from "./fixtures/main-database.js";

function inDirectory(run: (filename: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "bucketeer-migrations-"));
  try {
    run(join(directory, "budget.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const beforePreviousGoalMonth of [false, true]) {
  test(`a database from main${beforePreviousGoalMonth ? " (before previous_goal_month)" : ""} is stamped as version 1, migrated to the latest version, and keeps all its data`, () => {
    inDirectory((filename) => {
      createMainDatabase(filename, { beforePreviousGoalMonth });
      const core = openBucketeer(filename, { now: () => new Date("2026-11-20T12:00:00.000Z") });
      try {
        assert.deepEqual(core.listBudgets().map((budget) => [budget.id, budget.name]), [["b1", "Household"]]);
        assert.deepEqual(core.listAccounts("b1").map((account) => [account.id, account.name, account.balance, account.closed]), [
          ["a1", "Checking", 100000, false],
          ["a2", "Wallet", 0, true],
        ]);
        const table = core.listBucketTable("b1");
        assert.deepEqual(table.groups.map((group) => [group.id, group.name]), [["g1", "Fixed"], ["g2", "Goals"]]);
        assert.deepEqual(table.buckets.map((bucket) => [bucket.id, bucket.name, bucket.type, bucket.goalMonth, bucket.archived]), [
          ["k1", "Rent", "recurring", null, false],
          ["k2", "Trip", "goal", "2027-08", false],
          ["k3", "Old", "plain", null, true],
        ]);
        // The schema still works after stamping: a goal edit records and undoes through previous_goal_month.
        const moved = core.editBucket("k2", { goalMonth: "2027-09" });
        assert.equal(core.revertBucket("k2", { goalMonth: "2027-08", revertOf: moved.updatedAt }).goalMonth, "2027-08");
        // Migration 2 gave the old accounts a register.
        core.addTransaction("a1", { date: "2026-11-20", amount: 5_000, category: { kind: "income" } });
        assert.equal(core.openAccount("a1").balance, 105_000);
        // Migration 3 gave them the assignment ledger.
        assert.equal(core.assign("k1", { month: "2026-11", amount: 5_000 }).assigned, 5_000);
      } finally {
        core.close();
      }
      assert.equal(schemaVersion(filename), LATEST_VERSION);
    });
  });
}

test("an unversioned database from main is stamped, not rebuilt", () => {
  inDirectory((filename) => {
    createMainDatabase(filename);
    const database = new DatabaseSync(filename);
    try {
      // Stamping runs nothing; only migrations after 1 do.
      assert.deepEqual(migrate(database), [2, 3, 4, 5]);
      assert.equal(Number(database.prepare("PRAGMA user_version").get()?.user_version), LATEST_VERSION);
      assert.equal(Number(database.prepare("SELECT count(*) AS n FROM buckets").get()?.n), 3);
    } finally {
      database.close();
    }
  });
});

test("a fresh database is created at the latest version, and re-opening it runs nothing", () => {
  inDirectory((filename) => {
    openBucketeer(filename).close();
    assert.equal(schemaVersion(filename), LATEST_VERSION);
    const database = new DatabaseSync(filename);
    try {
      assert.deepEqual(migrate(database), []);
    } finally {
      database.close();
    }
    assert.equal(schemaVersion(filename), LATEST_VERSION);
  });
  const memory = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(migrate(memory), [1, 2, 3, 4, 5]);
    assert.deepEqual(migrate(memory), []);
  } finally {
    memory.close();
  }
});

test("a database newer than this Bucketeer is refused rather than opened", () => {
  inDirectory((filename) => {
    const database = new DatabaseSync(filename);
    database.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
    database.close();
    assert.throws(() => openBucketeer(filename), /newer/);
  });
});

test("upgrading a register keeps its transactions and starts them uncleared", () => {
  inDirectory((filename) => {
    createRegisterDatabase(filename);
    const upgraded = openBucketeer(filename);
    try {
      assert.deepEqual(upgraded.listTransactions("a1").transactions.map((row) => [row.payee, row.amount, row.runningBalance, row.cleared]), [
        ["", -300, 100_200, false], ["Bonus", 500, 100_500, false],
      ]);
    } finally {
      upgraded.close();
    }
  });
});

test("opening an older register leaves its version intact until migration", () => {
  inDirectory((filename) => {
    createRegisterDatabase(filename);
    const database = openDatabase(filename);
    try {
      assert.equal(versionOf(database), 2);
      migrate(database);
      assert.equal(versionOf(database), LATEST_VERSION);
    } finally {
      database.close();
    }
  });
});
