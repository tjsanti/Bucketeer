import { ApiError, type createClient } from "../client.js";
import { el, reportFailure, setNote } from "./dom.js";
import { archiveRows, backupRows } from "./settings.js";
import { openSheet } from "./sheet.js";

export function startupScreen(client: ReturnType<typeof createClient>, main: HTMLElement, state: "recovery" | "upgrade_waiting", reason: string) {
  const recovery = state === "recovery";
  const title = recovery ? "Recovery" : "Upgrade waiting";
  const note = el("div", { class: "note", role: "alert" });
  const card = el("section", { class: "card backups" }, el("h1", {}, title), el("p", {}, reason), note);
  document.title = title + " · Bucketeer";
  main.parentElement?.classList.add("startup");
  main.replaceChildren(card);

  if (recovery) {
    const list = el("ul", { class: "backup-list", "aria-label": "Backups" });
    card.append(el("p", {}, "Bucketeer preserves the original files before replacing your data."), list);
    reportFailure(client.recoveryBackups().then(({ backups, listError, archives }) => {
      card.append(...archiveRows(archives));
      if (listError) setNote(note, listError);
      if (backups.length) list.append(...backupRows(client, backups, note, "recovery"));
      else if (!listError) list.replaceWith(el("p", { class: "muted" }, "No backups found."));
    }), note);
  } else {
    const retry = el("button", { class: "btn btn-primary" }, "Retry");
    retry.addEventListener("click", () => {
      retry.disabled = true;
      reportFailure(client.resume("retry").then(() => window.location.replace("/")).finally(() => { retry.disabled = false; }), note);
    });
    card.append(retry);
  }

  const label = recovery ? "Start empty" : "Upgrade without a backup";
  const button = el("button", { class: "btn btn-secondary" }, label);
  button.addEventListener("click", () => {
    const input = el("input", { class: "input", autocomplete: "off" });
    openSheet({
      title: label, submitLabel: label, returnFocus: () => button,
      body: () => [
        el("p", {}, recovery ? "This replaces all budgets with an empty database. Your backups stay available."
          : "If the upgrade fails, you could lose data. Retry with a backup if you can."),
        el("label", { class: "field" }, recovery ? "Type EMPTY to start empty" : "Type UPGRADE to continue", input),
      ],
      fieldFor: (error) => error instanceof ApiError && error.code === "invalid_input" ? input : null,
      submit: async () => {
        await client.resume(recovery ? "empty" : "upgrade", { confirmation: input.value });
        window.location.replace("/");
      },
    });
  });
  card.append(button);
}
