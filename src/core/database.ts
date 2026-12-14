import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(filename: string): DatabaseSync {
  if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename, { timeout: 5_000 });
  try {
    configure(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function configure(database: DatabaseSync) {
  database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
}

// Finish the WAL and release all statements before replacing the main file.
// Switching journal mode requires exclusive access, so another open connection
// can refuse the swap instead of replaying its WAL onto the replacement.
export function replaceDatabase(database: DatabaseSync, filename: string, source: string, refresh: () => void) {
  const stage = mkdtempSync(filename + ".restore-");
  const candidate = join(stage, "new.sqlite");
  const original = join(stage, "original.sqlite");
  let keepOriginal = false;
  function reopen() {
    database.open();
    configure(database);
    refresh();
  }
  try {
    copyFileSync(source, candidate);
    chmodSync(candidate, 0o600);
    if (database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy ||
        database.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
      throw new Error("The database is in use.");
    }
    database.close();
    try {
      linkSync(filename, original);
      renameSync(candidate, filename);
      keepOriginal = true;
      reopen();
      keepOriginal = false;
    } catch (error) {
      if (database.isOpen) database.close();
      if (keepOriginal) {
        renameSync(original, filename);
        keepOriginal = false;
      }
      reopen();
      throw error;
    }
  } finally {
    if (!keepOriginal) removeStage(stage);
  }
}

// Cleanup errors must not turn a committed replacement into a reported failure.
export function removeStage(path: string) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    console.error("Could not remove staging directory.", path, error);
  }
}

// Run on a writable private copy. Read-only SQLite skips CHECK constraints.
export function checkIntegrity(copy: DatabaseSync) {
  if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || copy.prepare("PRAGMA foreign_key_check").get()) {
    throw new Error("The database failed its integrity check.");
  }
}
