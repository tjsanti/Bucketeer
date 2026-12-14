import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

export function replacementMarker(filename: string) {
  if (filename === ":memory:") return "initial";
  try {
    const marker = readFileSync(filename + ".generation", "utf8");
    if (/^(restore|empty)-[a-f0-9-]{36}$/.test(marker)) return marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const { ino, birthtimeNs } = statSync(filename, { bigint: true });
      return createHash("sha256").update(`${ino}:${birthtimeNs}`).digest("hex");
    }
  }
  // Refuse writes from older tabs if the previous generation cannot be read.
  return randomUUID();
}

// Publish the generation first. A crash between renames can force a reload,
// but can never leave an old tab authorized to write to a new database.
export function installDatabase(candidate: string, filename: string, action: "restore" | "empty") {
  const marker = candidate + ".generation";
  writeFileSync(marker, action + "-" + randomUUID(), { flag: "wx", mode: 0o600 });
  renameSync(marker, filename + ".generation");
  renameSync(candidate, filename);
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
      installDatabase(candidate, filename, "restore");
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
    throw new Error("SQLite reported structural damage or a constraint violation.");
  }
}
