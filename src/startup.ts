import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LATEST_VERSION, migrate, versionOf } from "./core/migrations.js";
import { BackupError, createBackups } from "./core/backups.js";
import { type Bucketeer, BudgetError, openBucketeer } from "./core/index.js";

export interface Paused {
  reason: string;
  status: "upgrade_waiting" | "recovery";
  backups?: ReturnType<typeof createBackups>;
  close?(): void;
  resume(action: string, input: unknown): Bucketeer | Paused;
}

export function startup(file: string, backupDir: string, mode: "start" | "retry" | "upgrade" = "start"): Bucketeer | Paused {
  try {
    if (file !== ":memory:") {
      const files = databaseFiles(file);
      if (!files.includes(file)) {
        const paused = recovery(file, backupDir, "The database is missing.");
        const list = paused.backups.list();
        if (files.length || list.backups.length || mode !== "start" || (list.listError && !list.listError.startsWith("ENOTDIR"))) return paused;
        paused.close();
      } else {
        inspect(file, files);
      }
    }
    return openBucketeer(file, { backupDir, skipUpgradeBackup: mode === "upgrade" });
  } catch (error) {
    if (!(error instanceof BackupError)) {
      console.error("Could not open database.", error);
      return recovery(file, backupDir, "Bucketeer could not open the database.");
    }
    return {
      status: "upgrade_waiting",
      reason: "Bucketeer could not save a pre-upgrade backup. Free some space or fix the backup folder, then retry.",
      resume(action, input) {
        if (action === "retry") return startup(file, backupDir, "retry");
        if (action !== "upgrade" || (input as { confirmation?: string })?.confirmation !== "UPGRADE") {
          throw new BudgetError("invalid_input", "Type UPGRADE to upgrade without a backup.");
        }
        return startup(file, backupDir, "upgrade");
      },
    };
  }
}

function databaseFiles(file: string) {
  return ["", "-wal", "-shm", "-journal"].map((suffix) => file + suffix).filter((path) => {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("Expected a regular database file.");
    return !!entry;
  });
}

function copyFiles(files: string[], directory: string) {
  for (const path of files) {
    const target = join(directory, basename(path));
    copyFileSync(path, target);
    chmodSync(target, 0o600);
  }
}

// SQLite can replay a journal or discard sidecars just by opening a database.
// Inspect crash remnants on a private copy before letting SQLite touch the originals.
function inspect(file: string, files: string[]) {
  const scratch = files.length > 1 ? mkdtempSync(join(tmpdir(), "bucketeer-inspect-")) : undefined;
  try {
    if (scratch) copyFiles(files, scratch);
    const path = scratch ? join(scratch, basename(file)) : file;
    const db = new DatabaseSync(path, { readOnly: !scratch });
    let version: number;
    try {
      version = versionOf(db);
      db.prepare("SELECT id, name, created_at, updated_at FROM budgets LIMIT 0");
      if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
        throw new Error("The database failed its integrity check.");
      }
    } finally {
      db.close();
    }
    // Integrity checks cannot detect missing tables. Prepare the app's statements
    // on the copy too, without running any pending upgrade before its backup.
    if (scratch && version >= LATEST_VERSION) openBucketeer(path).close();
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

function preserve(file: string, folder: string) {
  const files = databaseFiles(file);
  if (!files.length) return [];
  function archive(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    copyFiles(files, mkdtempSync(join(path, "pre-restore-" + Date.now() + "-")));
  }
  try {
    archive(folder);
  } catch {
    archive(file + ".backups");
  }
  return files.filter((path) => path !== file);
}

// Use an empty schema for preview validation without opening or creating the live file.
function recovery(file: string, backupDir: string, reason: string) {
  const schema = new DatabaseSync(":memory:");
  migrate(schema);
  const backups = createBackups(schema, file, () => new Date(), backupDir);
  return {
    status: "recovery" as const, reason, backups,
    close: () => schema.close(),
    resume(action: string, input: unknown) {
      const { id, confirmation } = (input ?? {}) as { id?: unknown; confirmation?: unknown };
      if (action === "empty" && confirmation !== "EMPTY") throw new BudgetError("invalid_input", "Type EMPTY to start empty.");
      if (action !== "empty" && (action !== "restore" || typeof id !== "string")) {
        throw new BudgetError("invalid_input", "Choose a backup.");
      }
      mkdirSync(dirname(file), { recursive: true });
      const stage = mkdtempSync(file + ".recovery-");
      try {
        const candidate = join(stage, "new.sqlite");
        if (action === "empty") openBucketeer(candidate).close();
        else backups.stageRecovery(String(id), candidate);
        chmodSync(candidate, 0o600);
        let sidecars: string[];
        try {
          sidecars = preserve(file, backups.list().folder);
        } catch (error) {
          throw new BackupError(`Could not keep a copy of the original files. Nothing was replaced. ${(error as Error).message}`);
        }
        // Keep the old main file in place until the checked replacement is ready.
        // A failed rename can still put every original sidecar back.
        const moved = new Map<string, string>();
        try {
          for (const path of sidecars) {
            const target = join(stage, basename(path));
            renameSync(path, target);
            moved.set(path, target);
          }
          renameSync(candidate, file);
        } catch (error) {
          for (const [path, target] of moved) renameSync(target, path);
          throw error;
        }
        return openBucketeer(file, { backupDir });
      } finally {
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch (error) {
          console.error("Could not remove recovery staging directory.", error);
        }
      }
    },
  };
}
