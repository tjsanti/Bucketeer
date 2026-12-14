import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LATEST_VERSION, migrate, versionOf } from "./migrations.js";

const { version } = JSON.parse(readFileSync(findPackageJSON("./", import.meta.url)!, "utf8")) as { version: string };

export class BackupError extends Error {}

export interface Backup {
  id: string;
  kind: "manual" | "scheduled" | "pre-upgrade" | "pre-restore";
  takenAt: string;
  size: number;
  schemaVersion: number;
  budgetCount: number;
  version: string;
}

export interface BackupPreview extends Backup {
  budgets: string[];
  lastTransaction: string | null;
}

export interface BackupList {
  folder: string;
  backups: Backup[];
  lastError: string | null;
  listError?: string;
}

// Keep each copy self-contained. Only the final rename publishes it, including its metadata.
function list(folder: string): Backup[] {
  const backups: Backup[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const match = /^(manual|scheduled|pre-upgrade|pre-restore)-(\d{13})-v([\w.+-]+)-s(\d+)-b(\d+)-[a-f0-9-]{36}\.sqlite$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    backups.push({
      id: entry.name.slice(0, -7), kind: match[1] as Backup["kind"], takenAt: new Date(Number(match[2])).toISOString(),
      version: match[3]!, schemaVersion: Number(match[4]), budgetCount: Number(match[5]),
      size: statSync(join(folder, entry.name)).size,
    });
  }
  return backups.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
}

function check(file: string) {
  // SQLite skips CHECK constraints during integrity_check on a read-only connection.
  const copy = new DatabaseSync(file);
  try {
    const integrity = copy.prepare("PRAGMA integrity_check").get()?.integrity_check;
    const schemaVersion = versionOf(copy);
    const budgetCount = Number(copy.prepare("SELECT count(*) AS n FROM budgets").get()?.n);
    if (copy.prepare("PRAGMA foreign_key_check").get() || integrity !== "ok" || !Number.isInteger(schemaVersion) || !Number.isInteger(budgetCount)) {
      throw new Error("The backup failed its integrity check.");
    }
    return { schemaVersion, budgetCount };
  } finally {
    copy.close();
  }
}

export function createBackups(database: DatabaseSync, filename: string, clock: () => Date, directory?: string) {
  let temporary: string | undefined;
  let lastError: string | null = null;
  const folder = () => directory ? resolve(directory) : filename === ":memory:"
    ? temporary ??= mkdtempSync(join(tmpdir(), "bucketeer-backups-"))
    : resolve(dirname(filename), "backups");

  function take(kind: Backup["kind"]): Backup {
    const path = folder();
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const nonce = randomUUID();
    const file = join(path, nonce + ".tmp");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    try {
      const now = clock();
      database.prepare("VACUUM INTO ?").run(file);
      const { schemaVersion, budgetCount } = check(file);
      const id = `${kind}-${now.getTime()}-v${version}-s${schemaVersion}-b${budgetCount}-${nonce}`;
      const size = statSync(file).size;
      renameSync(file, join(path, id + ".sqlite"));
      lastError = null;
      return { id, kind, takenAt: now.toISOString(), version, schemaVersion, budgetCount, size };
    } finally {
      rmSync(file, { force: true });
    }
  }

  // Read columns by name. Older, unversioned files may have added columns in a different order.
  function tables() {
    const quote = (name: unknown) => '"' + String(name).replaceAll('"', '""') + '"';
    const rows = database.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    return rows.map(({ name }) => {
      const columns = database.prepare("SELECT name FROM pragma_table_info(?)").all(name!).map((row) => quote(row.name)).join(", ");
      return { name: quote(name), columns };
    });
  }

  function staged<T>(id: string, action: string, use: (file: string, backup: Backup) => T): T {
    try {
      return withCopy(id, use);
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(`${action} failed. ${(error as Error).message}`);
    }
  }

  function withCopy<T>(id: string, use: (file: string, backup: Backup) => T): T {
    const path = folder();
    const backup = list(path).find((entry) => entry.id === id);
    if (!backup) throw new BackupError("Backup not found.");
    const directory = mkdtempSync(join(tmpdir(), "bucketeer-restore-"));
    try {
      const file = join(directory, "copy.sqlite");
      // Taking the undo copy can prune the selected backup.
      copyFileSync(join(path, backup.id + ".sqlite"), file);
      if (backup.version.localeCompare(version, "en", { numeric: true }) > 0 || backup.schemaVersion > LATEST_VERSION) {
        throw new BackupError("This backup needs a newer Bucketeer. Upgrade before restoring.");
      }
      try {
        const { schemaVersion, budgetCount } = check(file);
        if (schemaVersion > LATEST_VERSION) throw new BackupError("This backup needs a newer Bucketeer. Upgrade before restoring.");
        if (schemaVersion !== backup.schemaVersion || budgetCount !== backup.budgetCount) {
          throw new Error("The schema version or budget count has changed.");
        }
        const copy = new DatabaseSync(file);
        try {
          migrate(copy);
          for (const { name, columns } of tables()) copy.prepare(`SELECT ${columns} FROM ${name} LIMIT 0`);
        } finally {
          copy.close();
        }
      } catch (error) {
        if (error instanceof BackupError) throw error;
        throw new BackupError(`This backup failed its integrity check. ${(error as Error).message}`);
      }
      return use(file, backup);
    } finally {
      // A cleanup failure must never turn a committed restore into a reported failure.
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        console.error("Could not remove staged backup", error);
      }
    }
  }

  return {
    preview(id: string): BackupPreview {
      return staged(id, "Preview", (file, backup) => {
        const copy = new DatabaseSync(file, { readOnly: true });
        try {
          const budgets = copy.prepare("SELECT name FROM budgets ORDER BY name").all().map((row) => String(row.name));
          const lastTransaction = copy.prepare("SELECT max(date) AS date FROM transactions").get()?.date as string | null;
          return { ...backup, budgets, lastTransaction };
        } finally {
          copy.close();
        }
      });
    },
    restore(id: string) {
      return staged(id, "Restore", (file) => {
        const undo = this.take("pre-restore");
        // The live connection stays open, including for the in-memory demo. SQLite rolls
        // back every table together if an insert or a deferred foreign key check fails.
        database.prepare("ATTACH DATABASE ? AS incoming").run(file);
        try {
          database.exec("BEGIN IMMEDIATE");
          try {
            database.exec("PRAGMA defer_foreign_keys = ON");
            const schema = tables();
            for (const { name } of schema) database.exec(`DELETE FROM main.${name}`);
            for (const { name, columns } of schema) database.exec(`INSERT INTO main.${name} SELECT ${columns} FROM incoming.${name}`);
            database.exec("COMMIT");
          } catch (error) {
            if (database.isTransaction) database.exec("ROLLBACK");
            throw error;
          }
        } finally {
          database.exec("DETACH DATABASE incoming");
        }
        return undo;
      });
    },
    list(): BackupList {
      const path = folder();
      let backups: Backup[] = [];
      try {
        backups = list(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return { folder: path, backups, lastError, listError: (error as Error).message };
        }
      }
      return { folder: path, backups, lastError };
    },
    take(kind: Backup["kind"] = "manual"): Backup {
      try {
        return take(kind);
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Could not write the backup.";
        throw new BackupError(lastError);
      }
    },
    close() {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    },
  };
}
