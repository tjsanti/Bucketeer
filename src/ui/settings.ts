import type { createClient } from "../client.js";
import type { Backup, BackupList } from "../core/backups.js";
import { openSheet } from "./sheet.js";
import { el, messageOf, reportFailure, setNote } from "./dom.js";

const time = (backup: Backup) => el("time", { datetime: backup.takenAt }, new Date(backup.takenAt).toLocaleString());

export function settingsPage(client: ReturnType<typeof createClient>, state: BackupList) {
  const button = el("button", { class: "btn btn-primary", type: "button" }, "Back up now");
  const note = el("div", { class: "note", role: "alert" });
  const result = el("div", { role: "status" });
  const list = el("ul", { class: "backup-list", "aria-label": "Backups" });

  function render({ backups, lastError, listError }: BackupList) {
    setNote(note, lastError ? `Backup failed. ${lastError}` : listError ?? null);
    result.replaceChildren();
    if (!lastError && !listError) {
      if (backups[0]) result.append("Last backup ", time(backups[0]));
      else result.append("No backups yet.");
    }
    list.replaceChildren(...backups.map((backup) => {
      const preview = el("button", { type: "button", class: "btn btn-secondary" }, "Preview");
      preview.addEventListener("click", () => reportFailure(showPreview(backup, preview), note));
      return el("li", {},
        el("strong", {}, backup.kind[0]!.toUpperCase() + backup.kind.slice(1)),
        time(backup), el("span", { class: "muted" }, `${backup.size.toLocaleString()} bytes`), preview);
    }));
  }

  async function showPreview(backup: Backup, opener: HTMLButtonElement) {
    opener.disabled = true;
    try {
      const copy = await client.previewBackup(backup.id);
      if (!opener.isConnected) return;
      openSheet({
        title: "Backup preview",
        returnFocus: () => opener,
        body: () => [
          el("div", {}, time(copy), el("div", { class: "muted" }, `Bucketeer ${copy.version} · ${copy.size.toLocaleString()} bytes`)),
          el("div", {}, el("strong", {}, "Budgets"),
            ...copy.budgets.map((name) => el("div", {}, name)), copy.budgets.length ? null : " None"),
          el("div", {}, el("strong", {}, "Last transaction"), " ", copy.lastTransaction ?? "None"),
          el("div", {}, "Restoring replaces every budget. Bucketeer takes a pre-restore backup first so you can undo the restore."),
        ],
        submitLabel: "Restore",
        submit: async () => {
          await client.restoreBackup(copy.id);
          window.location.reload();
        },
      });
    } catch (error) {
      if (!opener.isConnected) return;
      openSheet({
        title: "Backup preview",
        returnFocus: () => opener,
        body: () => [time(backup), el("div", { role: "alert" }, messageOf(error))],
        submitLabel: "Done",
        submit: () => Promise.resolve(),
      });
    } finally {
      opener.disabled = false;
    }
  }

  render(state);
  async function take() {
    button.disabled = true;
    button.textContent = "Backing up…";
    try {
      await client.takeBackup();
      render(await client.listBackups());
    } finally {
      button.disabled = false;
      button.textContent = "Back up now";
    }
  }
  button.addEventListener("click", () => reportFailure(take(), (reason) => {
    result.replaceChildren();
    setNote(note, `Backup failed. ${reason}`);
  }));

  return el("div", { class: "page" },
    el("div", { class: "page-row" }, el("h1", {}, "Settings")),
    el("section", { class: "card backups" },
      el("div", { class: "page-row" }, el("h2", {}, "Backups"), button),
      el("div", {}, el("strong", {}, "Folder"), el("div", { class: "muted" }, state.folder)),
      result, note, list));
}
