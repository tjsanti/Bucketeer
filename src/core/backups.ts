import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type BackupSettings, defaults, readSettings, saveSettings, scheduleCheckMs, readBackupSettings } from "./backup-settings.js";
import type { Calendar } from "./time.js";
import { checkIntegrity, removeStage, replaceDatabase, replacementMarker } from "./database.js";
import { BudgetError } from "./types.js";
import { LATEST_VERSION, migrate, versionOf } from "./migrations.js";

const { version } = JSON.parse(readFileSync(findPackageJSON("./", import.meta.url)!, "utf8")) as { version: string };

export class BackupError extends Error {}

const newerBackup = "This backup needs a newer Bucketeer. Upgrade before restoring.";

export interface Backup {
  fallback?: boolean;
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

export interface RecoveryArchive {
  id: string;
  path: string;
  takenAt: string;
}

export interface BackupList {
  archives?: RecoveryArchive[];
  listErrorCode?: string;
  folder: string;
  backups: Backup[];
  lastError: string | null;
  listError?: string;
  folderError?: string;
}

function list(folder: string, archives: RecoveryArchive[]): Backup[] {
  const backups: Backup[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const archive = /^pre-restore-(\d{13})-[a-zA-Z0-9]{6}$/.exec(entry.name);
      if (archive) archives.push({
        id: entry.name, path: join(folder, entry.name), takenAt: new Date(Number(archive[1])).toISOString(),
      });
      continue;
    }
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

// Newest first. Fill daily slots first, then sample older history once per
// Monday-based server week. Multiple backups on a retained day use one slot.
function backupsToPrune(backups: Backup[], settings: BackupSettings, calendar: Calendar) {
  const days = new Set<string>();
  const weeks = new Set<number>();
  const counts = { "pre-upgrade": 0, "pre-restore": 0 };
  return backups.filter(({ kind, takenAt }) => {
    if (kind === "manual") return false;
    if (kind !== "scheduled") return ++counts[kind] > 3;
    const day = calendar.dateOf(new Date(takenAt));
    if (days.has(day)) return true;
    if (days.size < settings.daily) {
      days.add(day);
      return false;
    }
    const week = Math.floor((Date.parse(day) / 86400000 + 3) / 7);
    if (weeks.has(week) || weeks.size >= Math.max(settings.weekly, days.size ? 0 : 1)) return true;
    weeks.add(week);
    return false;
  });
}

function checkBackup(file: string) {
  const copy = new DatabaseSync(file);
  try {
    checkIntegrity(copy);
    const schemaVersion = versionOf(copy);
    const budgetCount = Number(copy.prepare("SELECT count(*) AS n FROM budgets").get()?.n);
    if (!Number.isInteger(schemaVersion) || !Number.isInteger(budgetCount)) {
      throw new Error("The schema version or budget count is invalid.");
    }
    return { schemaVersion, budgetCount };
  } finally {
    copy.close();
  }
}

// VACUUM changes the file layout. Compare logical contents in row order, including
// changes with identical timestamps and data restored from an older copy.
function fingerprint(db: DatabaseSync) {
  const hash = createHash("sha256").update(String(versionOf(db)));
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const table = String(name);
    hash.update(table);
    for (const row of db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}" ORDER BY rowid`).iterate()) {
      hash.update(JSON.stringify(row));
    }
  }
  return hash.digest("hex");
}

// Validate against the app schema, independent of extra objects in the live database.
// Older databases may have added the same columns in a different order.
function tables() {
  const schema = new DatabaseSync(":memory:");
  try {
    migrate(schema);
    const rows = schema.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    return rows.map(({ name }) => {
      const columns = schema.prepare("SELECT name FROM pragma_table_info(?)").all(name!).map((row) => row.name).join(", ");
      return { name: String(name), columns };
    });
  } finally {
    schema.close();
  }
}

export interface DatabaseContext {
  database: DatabaseSync;
  filename: string;
  clock: () => Date;
  calendar: Calendar;
}

export function createBackups({ database, filename, clock, calendar }: DatabaseContext,
  validate: (file: string) => void, directory?: string) {
  let marker: string | undefined;
  let temporary: string | undefined;
  let usingFallback = false;
  let lastFailure: string | null = null;
  let lastError: string | null = null;
  const folder = () => directory ? resolve(directory) : filename === ":memory:"
    ? temporary ??= mkdtempSync(join(tmpdir(), "bucketeer-backups-"))
    : resolve(dirname(filename), "backups");

  const fallback = resolve(filename + ".backups");
  const location = (backup: Backup) => join(backup.fallback ? fallback : folder(), backup.id + ".sqlite");

  let settings = defaults;
  let settingsError: string | undefined;
  function loadSettings() {
    try {
      settings = readSettings(folder());
      settingsError = undefined;
    } catch (error) {
      settingsError = `Could not read backup settings. ${(error as Error).message}`;
      console.error(settingsError);
    }
  }
  loadSettings();
  function folderWarning() {
    if (filename === ":memory:") return;
    try {
      let parent = folder();
      while (!statSync(parent, { throwIfNoEntry: false }) && dirname(parent) !== parent) parent = dirname(parent);
      accessSync(parent, constants.W_OK | constants.X_OK);
    } catch (error) {
      return `Backup folder is not writable by UID ${process.getuid?.() ?? "unknown"}. ${(error as Error).message}`;
    }
  }

  const warning = folderWarning();
  if (warning) console.error(warning);

  // Filenames must preserve publication order even when the clock has coarse resolution.
  let lastPublished = 0;
  // Only the final rename publishes the checked copy and its metadata.
  function writeBackup(kind: Backup["kind"], path: string): Backup {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const nonce = randomUUID();
    const file = join(path, nonce + ".tmp");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    try {
      const previous = kind.startsWith("pre-") && service.list().backups.find((entry) => entry.kind === kind);
      const now = new Date(Math.max(clock().getTime(), lastPublished + 1, previous ? Date.parse(previous.takenAt) + 1 : 0));
      database.prepare("VACUUM INTO ?").run(file);
      const { schemaVersion, budgetCount } = checkBackup(file);
      const id = `${kind}-${now.getTime()}-v${version}-s${schemaVersion}-b${budgetCount}-${nonce}`;
      const size = statSync(file).size;
      renameSync(file, join(path, id + ".sqlite"));
      lastPublished = now.getTime();
      if (path === folder()) {
        lastError = null;
        usingFallback = false;
      }
      return { id, kind, takenAt: now.toISOString(), version, schemaVersion, budgetCount, size };
    } finally {
      rmSync(file, { force: true });
    }
  }

  let unchanged: string | undefined;
  function due(latest?: Backup, graceMs = 0) {
    if (settings.intervalHours === null) return false;
    const since = latest?.takenAt ?? database.prepare("SELECT min(created_at) AS first FROM budgets").get()?.first;
    if (!since || clock().getTime() - Date.parse(String(since)) < settings.intervalHours * 3600000 + graceMs) return false;
    if (!latest) return true;

    // Both our own writes and commits by other connections invalidate this comparison.
    const key = [latest.id, database.prepare("SELECT total_changes() AS n").get()?.n,
      database.prepare("PRAGMA data_version").get()?.data_version].join(":");
    if (key === unchanged) return false;
    try {
      const copy = new DatabaseSync(location(latest), { readOnly: true });
      try {
        if (fingerprint(copy) !== fingerprint(database)) return true;
        unchanged = key;
        return false;
      } finally {
        copy.close();
      }
    } catch {
      // An unreadable copy cannot establish that the live data is protected.
      return true;
    }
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
    const backup = service.list().backups.find((entry) => entry.id === id);
    if (!backup) throw new BackupError("Backup not found.");
    const directory = mkdtempSync(join(tmpdir(), "bucketeer-restore-"));
    try {
      const file = join(directory, "copy.sqlite");
      // Taking the undo copy can prune the selected backup.
      copyFileSync(location(backup), file);
      if (backup.version.localeCompare(version, "en", { numeric: true }) > 0 || backup.schemaVersion > LATEST_VERSION) {
        throw new BackupError(newerBackup);
      }
      try {
        const { schemaVersion, budgetCount } = checkBackup(file);
        if (schemaVersion > LATEST_VERSION) throw new BackupError(newerBackup);
        if (schemaVersion !== backup.schemaVersion || budgetCount !== backup.budgetCount) {
          throw new Error("The schema version or budget count has changed.");
        }
        const copy = new DatabaseSync(file);
        try {
          migrate(copy);
          const table = copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
          for (const { name, columns } of tables()) {
            if (!table.get(name)) throw new Error(`Missing table: ${name}.`);
            copy.prepare(`SELECT ${columns} FROM ${name} LIMIT 0`);
          }
        } finally {
          copy.close();
        }
        validate(file);
      } catch (error) {
        if (error instanceof BackupError) throw error;
        throw new BackupError(`This backup failed its integrity check. ${(error as Error).message}`);
      }
      return use(file, backup);
    } finally {
      removeStage(directory);
    }
  }

  const service = {
    restoreMarker: () => marker ??= replacementMarker(filename),
    stageRecovery(id: string, destination: string) {
      staged(id, "Restore", (file) => copyFileSync(file, destination));
    },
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
    restore(id: string, transaction: (work: () => void) => void, refresh: () => void) {
      return staged(id, "Restore", (file) => {
        const undo = service.take("pre-restore");
        if (filename !== ":memory:") {
          replaceDatabase(database, filename, file, refresh);
          marker = undefined;
          unchanged = undefined;
          return undo;
        }
        database.prepare("ATTACH DATABASE ? AS incoming").run(file);
        try {
          transaction(() => {
            database.exec("PRAGMA defer_foreign_keys = ON");
            const schema = tables();
            for (const { name } of schema) database.exec(`DELETE FROM main.${name}`);
            for (const { name, columns } of schema) database.exec(`INSERT INTO main.${name} SELECT ${columns} FROM incoming.${name}`);
          });
        } finally {
          database.exec("DETACH DATABASE incoming");
        }
        marker = "restore-" + randomUUID();
        return undo;
      });
    },
    settings: () => ({ ...settings }),
    updateSettings(input: unknown) {
      const next = readBackupSettings(settings, input);
      try {
        saveSettings(folder(), next);
      } catch (error) {
        throw new BackupError((error as Error).message);
      }
      settingsError = undefined;
      const previous = settings.intervalHours;
      settings = next;
      if (next.intervalHours !== null && (previous === null || next.intervalHours < previous)) {
        service.runScheduledBackupIfDue();
      }
      return service.settings();
    },
    status() {
      const { backups, listError, folderError } = service.list();
      const latest = backups[0];
      const overdue = settings.intervalHours !== null && due(latest, scheduleCheckMs(settings.intervalHours));
      const error = lastError ?? folderError ?? settingsError ?? listError ?? null;
      const state = settings.intervalHours === null && !usingFallback ? "off" : error ? "failed" : overdue ? "overdue" : "ok";
      return { state, ...(folderError && !lastError && { folderError }), lastSuccess: latest?.takenAt ?? null, lastFailure, error, overdue } as const;
    },
    runScheduledBackupIfDue() {
      try {
        if (settingsError) loadSettings();
        if (!settingsError && due(service.list().backups[0])) service.take("scheduled");
      } catch (error) {
        if (!(error instanceof BackupError)) console.error("Could not check scheduled backups.", error);
      }
    },
    list(): BackupList {
      const path = folder();
      const folderError = folderWarning();
      if (settingsError && !folderError) loadSettings();
      const backups: Backup[] = [];
      const archives: RecoveryArchive[] = [];
      let listError: string | undefined;
      let listErrorCode: string | undefined;
      for (const dir of new Set(filename === ":memory:" ? [path] : [path, fallback])) {
        try {
          for (const backup of list(dir, archives)) {
            if (dir === path) backups.push(backup);
            else if (backup.kind.startsWith("pre-")) backups.push({ ...backup, fallback: true });
          }
        } catch (error) {
          const { code, message } = error as NodeJS.ErrnoException;
          if (code !== "ENOENT" && (!listError || listErrorCode === "ENOTDIR")) {
            listError = message;
            listErrorCode = code;
          }
        }
      }
      backups.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
      archives.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
      return { folder: path, backups, lastError: lastError ?? settingsError ?? null,
        ...(folderError && { folderError }), ...(listError && { listError }), ...(listErrorCode && { listErrorCode }), ...(archives.length && { archives }) };
    },
    take(kind: Backup["kind"] = "manual"): Backup {
      try {
        if (settingsError) loadSettings();
        let backup: Backup;
        try {
          backup = writeBackup(kind, folder());
        } catch (error) {
          if (!kind.startsWith("pre-") || filename === ":memory:") throw error;
          lastError = (error as Error).message;
          lastFailure = clock().toISOString();
          backup = { ...writeBackup(kind, fallback), fallback: true };
          usingFallback = true;
        }
        try {
          if (!settingsError) {
            for (const old of backupsToPrune(service.list().backups, settings, calendar)) rmSync(location(old));
          }
        } catch (error) {
          console.error("Could not prune backups.", error);
        }
        return backup;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Could not write the backup.";
        lastFailure = clock().toISOString();
        console.error(`Failed ${kind} backup.`, lastError);
        throw new BackupError(lastError);
      }
    },
    deleteManual(id: string) {
      const backup = service.list().backups.find((entry) => entry.id === id);
      if (backup?.kind !== "manual") throw new BudgetError("invalid_input", "Choose a manual backup to delete.");
      try {
        rmSync(join(folder(), backup.id + ".sqlite"));
      } catch (error) {
        throw new BackupError((error as Error).message);
      }
    },
    close() {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    },
  };
  return service;
}
