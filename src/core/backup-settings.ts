import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BudgetError } from "./types.js";

export interface BackupSettings {
  intervalHours: number | null;
  daily: number;
  weekly: number;
}

export function scheduleCheckMs(intervalHours: number) {
  return Math.max(1000, Math.min(180000, intervalHours * 3600000));
}

export const defaults: BackupSettings = { intervalHours: 24, daily: 7, weekly: 8 };

export function readBackupSettings(current: BackupSettings, input: unknown): BackupSettings {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(defaults, key))) {
    throw new BudgetError("invalid_input", "Unknown backup setting.");
  }
  const next = { ...current, ...input };
  if (next.intervalHours !== null && (!Number.isFinite(next.intervalHours) || next.intervalHours <= 0)) {
    throw new BudgetError("invalid_input", "Choose a positive interval in hours or Off.");
  }
  if (![next.daily, next.weekly].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new BudgetError("invalid_input", "Choose whole numbers of backups, zero or more.");
  }
  return next;
}

export function readSettings(folder: string) {
  try {
    return readBackupSettings(defaults, JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw error;
  }
}

export function saveSettings(folder: string, settings: BackupSettings) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, randomUUID() + ".tmp");
  writeFileSync(file, JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  try {
    renameSync(file, join(folder, "settings.json"));
  } finally {
    rmSync(file, { force: true });
  }
}
