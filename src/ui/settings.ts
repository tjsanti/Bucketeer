import type { createClient } from "../client.js";
import type { Backup, BackupList } from "../core/backups.js";
import { el, reportFailure, setNote } from "./dom.js";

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
    list.replaceChildren(...backups.map((backup) => el("li", {},
      el("strong", {}, "Manual"), time(backup), el("span", { class: "muted" }, `${backup.size.toLocaleString()} bytes`))));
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
