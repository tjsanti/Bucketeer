import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { versionOf } from "./migrations.js";

const { version } = JSON.parse(readFileSync(findPackageJSON("./", import.meta.url)!, "utf8")) as { version: string };

export class BackupError extends Error {}

export interface Backup {
  id: string;
  kind: "manual";
  takenAt: string;
  size: number;
  schemaVersion: number;
  budgetCount: number;
  version: string;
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
    const match = /^manual-(\d{13})-v([\w.+-]+)-s(\d+)-b(\d+)-[a-f0-9-]{36}\.sqlite$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    backups.push({
      id: entry.name.slice(0, -7), kind: "manual", takenAt: new Date(Number(match[1])).toISOString(),
      version: match[2]!, schemaVersion: Number(match[3]), budgetCount: Number(match[4]),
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
    if (integrity !== "ok" || !Number.isInteger(schemaVersion) || !Number.isInteger(budgetCount)) {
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

  function take(): Backup {
    const path = folder();
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const nonce = randomUUID();
    const file = join(path, nonce + ".tmp");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    try {
      const now = clock();
      database.prepare("VACUUM INTO ?").run(file);
      const { schemaVersion, budgetCount } = check(file);
      const id = `manual-${now.getTime()}-v${version}-s${schemaVersion}-b${budgetCount}-${nonce}`;
      const size = statSync(file).size;
      renameSync(file, join(path, id + ".sqlite"));
      lastError = null;
      return { id, kind: "manual", takenAt: now.toISOString(), version, schemaVersion, budgetCount, size };
    } finally {
      rmSync(file, { force: true });
    }
  }

  return {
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
    take(): Backup {
      try {
        return take();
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
