import { installCard } from "./install.js";
import type { BackupSettings } from "../core/backup-settings.js";
import type { createClient, Refreshed } from "../client.js";
import type { Backup, BackupList } from "../core/backups.js";
import { openSheet } from "./sheet.js";
import { el, icon, messageOf, reportFailure, setNote } from "./dom.js";

const time = (backup: Backup) => el("time", { datetime: backup.takenAt }, new Date(backup.takenAt).toLocaleString());

const kinds = { manual: "Manual", scheduled: "Scheduled", "pre-restore": "Pre-restore", "pre-upgrade": "Pre-upgrade" };

function age(backup: Backup) {
  const minutes = Math.floor((Date.now() - Date.parse(backup.takenAt)) / 60000);
  if (minutes < 1) return "less than a minute ago";
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

export function settingsPage(client: ReturnType<typeof createClient>, state: BackupList, settings: BackupSettings, refreshStatus: () => void, restored: (page: Refreshed<"settings">) => Promise<void>) {
  const updates = client.backupUpdates;
  const button = el("button", { class: "btn btn-primary", type: "button" }, "Back up now");
  const note = el("div", { class: "note", role: "alert" });
  const result = el("div", { role: "status" });
  const list = el("ul", { class: "backup-list", "aria-label": "Backups" });

  const preserved = el("div", { hidden: true });
  const enabled = el("input", { type: "checkbox", checked: settings.intervalHours !== null });
  const number = (value: number) => el("input", { type: "number", class: "input", min: "0", required: true, value: String(value) });
  const interval = number(settings.intervalHours ?? 24);
  interval.step = "any";
  interval.disabled = !enabled.checked;
  enabled.addEventListener("change", () => { interval.disabled = !enabled.checked; });
  const daily = number(settings.daily);
  const weekly = number(settings.weekly);
  const save = el("button", { class: "btn btn-secondary", type: "submit" }, "Save settings");
  const saved = el("div", { role: "status", class: "muted" });
  const form = el("form", { class: "backup-settings" },
    el("label", { class: "backup-toggle" }, enabled, "Scheduled backups"),
    el("div", { class: "backup-fields" },
      el("label", { class: "field" }, "Interval (hours)", interval),
      el("label", { class: "field" }, "Daily backups", daily),
      el("label", { class: "field" }, "Weekly backups", weekly)),
    save, saved);
  async function saveSettings() {
    save.disabled = true;
    try {
      const { page, ...next } = await updates.updateBackupSettings({
        intervalHours: enabled.checked ? interval.valueAsNumber : null, daily: daily.valueAsNumber, weekly: weekly.valueAsNumber,
      });
      saved.textContent = next.daily < settings.daily || next.weekly < settings.weekly
        ? "Extra backups will be removed at the next backup." : "Settings saved.";
      settings = next;
      showSaved(page);
    } finally {
      refreshStatus();
      save.disabled = false;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    reportFailure(saveSettings(), note);
  });

  function deleteButton(backup: Backup) {
    const remove = el("button", { class: "btn btn-quiet", type: "button" }, "Delete");
    remove.addEventListener("click", () => {
      if (!window.confirm(`Delete the manual backup from ${time(backup).textContent}? This cannot be undone.`)) return;
      reportFailure(updates.deleteBackup(backup.id).then(({ page }) => showSaved(page)).finally(refreshStatus), note);
    });
    return remove;
  }

  function render({ backups, lastError, listError, folderError, archives }: BackupList) {
    setNote(note, lastError ? `Backup failed. ${lastError}` : folderError ?? listError ?? null);
    result.replaceChildren();
    const off = settings.intervalHours === null;
    if (off) result.append(el("strong", {}, "Scheduled backups are off. "));
    if (backups[0]) {
      result.append("Last backup ", time(backups[0]));
      if (off) result.append(` (${age(backups[0])})`);
    } else if (!listError) result.append(el("span", {}, "No backups yet."));
    preserved.hidden = !archives?.length;
    preserved.replaceChildren(...archiveRows(archives));
    list.replaceChildren(...backupRows(client, backups, note, "settings", deleteButton, restored));
  }

  // A save's page replaces any read still on its way, even one that finishes later.
  let revision = 0;
  function showSaved(page: Refreshed<"settings">) {
    revision++;
    if (page) {
      try {
        render(page.backups);
        return;
      } catch (error) {
        console.error(error);
      }
    }
    setNote(note, "Your change was saved, but the backups could not refresh. Reload to see it.");
  }

  render(state);
  async function take() {
    button.disabled = true;
    button.textContent = "Backing up…";
    try {
      const { page } = await updates.takeBackup();
      saved.replaceChildren();
      showSaved(page);
    } finally {
      refreshStatus();
      button.disabled = false;
      button.textContent = "Back up now";
    }
  }
  button.addEventListener("click", () => reportFailure(take(), (reason) => {
    setNote(note, `Backup failed. ${reason}`);
  }));

  const root = el("div", { class: "page" },
    el("div", { class: "page-row" }, el("h1", {}, "Settings")),
    el("section", { class: "card backups" },
      el("div", { class: "page-row" }, el("h2", {}, "Backups"), button),
      el("div", {}, el("strong", {}, "Folder"), el("div", { class: "muted" }, state.folder)),
      form, result, note, list, preserved),
    installCard);
  return {
    root,
    async refresh() {
      const version = revision;
      const [next, schedule] = await Promise.all([client.listBackups(), client.backupSettings()]);
      if (version !== revision) return;
      settings = schedule;
      render(next);
    },
  };
}

export function backupRows(client: ReturnType<typeof createClient>, backups: Backup[], note: HTMLElement,
  mode: "settings" | "recovery", deleteButton?: (backup: Backup) => HTMLButtonElement, restored?: (page: Refreshed<"settings">) => Promise<void>) {
  const recovery = mode === "recovery";
  return backups.map((backup) => {
    const preview = el("button", { type: "button", class: "btn btn-secondary" }, "Preview");
    preview.addEventListener("click", () => reportFailure(showPreview(backup, preview), note));
    return el("li", {},
      el("strong", {}, kinds[backup.kind], backup.fallback && " (beside database)"),
      time(backup), el("span", { class: "muted" }, `${backup.size.toLocaleString()} bytes`), preview,
      backup.kind === "manual" && deleteButton?.(backup));
  });

  async function showPreview(backup: Backup, opener: HTMLButtonElement) {
    opener.disabled = true;
    try {
      const copy = await (recovery ? client.recoveryPreview : client.previewBackup)(backup.id);
      if (!opener.isConnected) return;
      openSheet({
        title: "Backup preview",
        returnFocus: () => opener,
        body: () => [
          el("div", {}, time(copy), el("div", { class: "muted" }, `Bucketeer ${copy.version} · ${copy.size.toLocaleString()} bytes`)),
          el("div", {}, el("strong", {}, "Budgets"),
            ...copy.budgets.map((name) => el("div", {}, name)), copy.budgets.length ? null : " None"),
          el("div", {}, el("strong", {}, "Last transaction"), " ", copy.lastTransaction ?? "None"),
          el("div", {}, recovery ? "Restoring replaces every budget. Bucketeer keeps a separate copy of the original files first." : "Restoring replaces every budget. Bucketeer takes a pre-restore backup first so you can undo the restore."),
        ],
        submitLabel: "Restore",
        submit: async () => {
          if (recovery) {
            await client.resume("restore", { id: copy.id });
            window.location.replace("/");
            return;
          }
          const { page } = await client.backupUpdates.restoreBackup(copy.id);
          await restored?.(page);
        },
      });
    } catch (error) {
      if (!opener.isConnected) return;
      openSheet({
        title: "Backup preview",
        returnFocus: () => opener,
        body: () => [time(backup), el("div", { class: "note", role: "alert" }, icon("alert", "sm"), el("span", {}, messageOf(error)))],
        submitLabel: "Done",
        submit: () => Promise.resolve(),
      });
    } finally {
      opener.disabled = false;
    }
  }
}

export function archiveRows(archives: BackupList["archives"]) {
  if (!archives?.length) return [];
  return [
    el("h3", {}, "Preserved files"),
    el("p", {}, "These original database files are kept for manual recovery. Bucketeer cannot restore them automatically."),
    el("ul", { class: "backup-list" }, ...archives.map(({ path, takenAt }) =>
      el("li", {}, el("strong", {}, "Original files"), el("time", { datetime: takenAt }, new Date(takenAt).toLocaleString()),
        el("span", { class: "muted" }, path)))),
  ];
}
