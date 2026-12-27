// Entry point: routing and loading. The History API drives the pages:
//   /settings                  -> server-wide settings
//   /                          -> the last-used (or first) budget's Buckets page, or the first-run card
//   /budgets/<id>/accounts     -> the Accounts page
//   /budgets/<id>/accounts/<accountId> -> that account's register
//   /budgets/<id>/buckets      -> the Buckets page
// The Accounts and Buckets pages take ?month=YYYY-MM (absent for the current month); in-app links keep the chosen month.
import { startupScreen } from "./startup.js";
import { ApiError, createClient } from "../client.js";
import type { Budget, MonthRange, RegisterSnapshot } from "../core/index.js";
import type { Page } from "../page.js";
import { createAccountsPage } from "./accounts.js";
import { createBucketsPage } from "./buckets.js";
import { byId, el, icon, messageOf, reportFailure, setNote } from "./dom.js";
import { createMonthHeader } from "./month-header.js";
import { createRegisterPage } from "./register.js";
import { recentActivity } from "./recent-activity.js";
import { settingsPage } from "./settings.js";
import { field, openSheet, textInput } from "./sheet.js";
import { accountPath, accountsPath, createShell, sectionPath } from "./shell.js";

// The HTML brings the first page's data, so only later pages and refreshes ask for it.
const pageData = document.getElementById("page-data")?.textContent;
let first = pageData ? JSON.parse(pageData) as { marker: string; page: Page } : undefined;

let reloading = false;
const client = createClient(window.location.origin, (restored) => {
  if (reloading) return;
  reloading = true;
  const notice = el("dialog", { class: "restore-notice", role: "alertdialog" },
    el("strong", {}, restored ? "Bucketeer was restored from a backup" : "Bucketeer needs to reload the latest data"), el("div", {}, "Reloading…"));
  document.body.append(notice);
  notice.showModal();
  window.setTimeout(() => window.location.reload(), 2000);
}, disconnected, first?.marker);
type Shown<K extends Page["kind"]> = Extract<Page, { kind: K }>;
const main = byId("main");
let routeSeq = 0;
let current: Budget | undefined;
// The month chosen on a month header and the server's current month, kept while moving between pages.
let chosenMonth: string | undefined;
let thisMonth: string | undefined;
// The header control that chose the month, refocused once the new month has drawn.
let monthFocus: "previous" | "next" | "picker" | undefined;

const shell = createShell({
  navigate: (path) => reportFailure(navigate(path), showProblem),
  newBudget: () => openBudgetSheet(),
  renameBudget: () => { if (current) openBudgetSheet(current); },
  undoFailed: showProblem,
});

/** The query that carries the chosen month, or "" for the current month. */
const monthQuery = (month: string | undefined) => month && month !== thisMonth ? `?month=${month}` : "";

/** Routes to a path; a path without a query keeps the chosen month. */
async function navigate(path: string): Promise<void> {
  const target = path === "/settings" || path.includes("?") ? path : `${path}${monthQuery(chosenMonth)}`;
  if (target !== window.location.pathname + window.location.search) window.history.pushState(null, "", target);
  await route();
}

function monthHeader(range: MonthRange, month: string) {
  return createMonthHeader({
    range,
    month,
    choose(next, from) {
      chosenMonth = next;
      monthFocus = from;
      reportFailure(navigate(window.location.pathname), showProblem);
    },
  });
}

/** Puts focus back on the month header after a month change redraws the page. */
function restoreMonthFocus(header: ReturnType<typeof createMonthHeader>): void {
  if (monthFocus) header.focus(monthFocus);
  monthFocus = undefined;
}

/** Name dialog for both "New budget" and "Rename budget". */
function openBudgetSheet(existing?: Budget): void {
  const name = field("Name", (id) => textInput(id, existing?.name ?? ""));
  const input = name.root.querySelector("input") as HTMLInputElement;
  openSheet({
    title: existing ? "Rename budget" : "New budget",
    submitLabel: existing ? "Save" : "Create budget",
    returnFocus: () => byId("budget-button"),
    body: () => [name.root],
    submit: async () => {
      if (existing) {
        await client.renameBudget(existing.id, { name: input.value });
        await route();
      } else {
        const budget = await client.createBudget({ name: input.value });
        await navigate(accountsPath(budget.id));
      }
    },
  });
}

/** Shows a failure nothing else handled: in the page's note, or as the page when it has none. */
function showProblem(message: string): void {
  const note = main.querySelector<HTMLElement>(".page > .note");
  if (note) setNote(note, message);
  else showMessage("Something went wrong", message);
}

function showMessage(title: string, message: string, retry = true): void {
  const note = el("div", { class: "note", role: "alert" });
  setNote(note, message);
  const retryButton = el("button", { class: "btn btn-secondary", type: "button" }, "Try again");
  retryButton.addEventListener("click", () => reportFailure(route(), showProblem));
  main.replaceChildren(el("div", { class: "page" }, el("div", { class: "page-row" }, el("h1", {}, title)), note, retry ? retryButton : null));
  document.title = `${title} · Bucketeer`;
}

function showFirstRun(): void {
  const name = field("Budget name", (id) => textInput(id, ""));
  const input = name.root.querySelector("input") as HTMLInputElement;
  const submit = el("button", { class: "btn btn-primary", type: "submit" }, "Create budget");
  const note = el("div", { class: "note", role: "alert" });
  const fields = el("fieldset", { class: "sheet-fields" }, name.root);
  const form = el("form", { class: "start-form", novalidate: true }, fields, note, submit);
  form.addEventListener("input", () => setNote(note, null));
  async function create(): Promise<void> {
    setNote(note, null);
    fields.disabled = submit.disabled = true;
    form.setAttribute("aria-busy", "true");
    try {
      const budget = await client.createBudget({ name: input.value });
      await navigate(accountsPath(budget.id));
    } catch (error) {
      setNote(note, messageOf(error));
      form.removeAttribute("aria-busy");
      fields.disabled = submit.disabled = false;
      input.focus();
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    reportFailure(create(), note);
  });
  refreshInPlace = checked => {
    reportFailure(client.listBudgets().then(async budgets => {
      if (!form.isConnected) return checked(false);
      if (budgets.length) {
        await route();
        return checked(false);
      }
      setNote(note, null);
      checked(true);
    }, () => checked(false)), showProblem);
  };
  main.replaceChildren(el("div", { class: "page" }, el("section", { class: "start card" }, el("h1", {}, "Start a budget"), form)));
  document.title = "Bucketeer";
  input.focus();
}

// Keep live forms attached during recovery so field values and selection survive.
let refreshInPlace: ((checked: (ok: boolean) => void) => void) | undefined;
const retry = el("button", { type: "button", class: "btn btn-secondary" }, "Retry");
const connectionMessage = el("span", {});
const connection = el("div", { class: "note backup-warning connection", role: "alert" },
  icon("alert", "sm"), connectionMessage, retry);
let healthOnly = false;
function disconnected(health = false): void {
  if (document.querySelector(".check-save")) return;
  connectionMessage.textContent = "Connection lost. Check your network and try again.";
  if (health && connection.isConnected) return;
  healthOnly = health;
  const footer = document.querySelector("dialog[open] .sheet-footer");
  if (footer && !footer.contains(connection)) footer.prepend(connection);
  else if (!connection.isConnected) main.prepend(connection);
}
document.addEventListener("close", event => {
  if (event.target instanceof HTMLDialogElement && event.target.contains(connection)) main.prepend(connection);
}, true);
window.addEventListener("offline", () => disconnected());
window.addEventListener("online", refreshBackupWarning);
retry.addEventListener("click", () => {
  if (retry.hasAttribute("aria-disabled")) return;
  retry.setAttribute("aria-disabled", "true");
  const owner = routeSeq;
  function finish(ok: boolean) {
    retry.removeAttribute("aria-disabled");
    if (!ok || owner !== routeSeq) return;
    const dialog = connection.closest("dialog");
    const focused = document.activeElement === retry;
    connection.remove();
    if (focused) (dialog?.querySelector<HTMLElement>("input:not(:disabled)") ?? main).focus();
  }
  if (refreshInPlace) refreshInPlace(finish);
  else reportFailure(route().finally(() => finish(false)), showProblem);
});

const backupWarning = el("div", { class: "note backup-warning", role: "alert" });
let healthRequest = 0;
async function readBackupWarning() {
  const request = ++healthRequest;
  try {
    const health = await client.status();
    if (health.status !== "ok") return;
    const { backups } = health;
    if (request !== healthRequest) return;
    if (healthOnly) connection.remove();
    else if (connection.isConnected) connectionMessage.textContent = "Server reachable. Retry to refresh this page.";
    if (backups.state === "failed" || backups.state === "overdue") {
      const message = backups.folderError ? "Backup folder unavailable." : backups.state === "failed" ? "Backup failed." : "Backup overdue.";
      backupWarning.replaceChildren(icon("alert", "sm"), el("a", { href: "/settings" }, `${message} Check backup settings.`));
      main.prepend(backupWarning);
    } else {
      backupWarning.remove();
    }
  } catch {
    // Keep the last known warning when the server is unreachable.
  }
}
function refreshBackupWarning() { reportFailure(readBackupWarning(), showProblem); }
window.setInterval(refreshBackupWarning, 60000);
window.addEventListener("focus", refreshBackupWarning);

// Whether anything was typed in the page since it was drawn.
let typed = false;
main.addEventListener("input", () => { typed = true; });

// Reads the page shown again. A page left behind calls it when a save or Undo of its own lands late.
let recheck = () => {};

/** Reads a page again behind the one shown. If the answer differs it redraws the page, or offers to when the page is in use. */
async function confirmPage(path: string, shown: Page, stale: () => boolean): Promise<void> {
  const written = client.written();
  // A save made meanwhile refreshes the page itself, or calls recheck.
  const done = () => stale() || client.written() !== written;
  try {
    let next: Page;
    // One still on its way, or refused, doesn't.
    do next = await client.page(path, done);
    while (!done() && client.keptPage(path) !== next);
    if (done() || JSON.stringify(next) === JSON.stringify(shown)) return;
    if (!typed && !document.querySelector("dialog[open]") && !main.querySelector(":focus")) return await route(undefined, next);
  } catch (error) {
    if (done()) return;
    const code = error instanceof ApiError ? error.code : "";
    if (code === "recovery" || code === "upgrade_waiting") {
      client.forgetPage(path);
      return await route();
    }
    if (code === "unreachable") return;
  } finally {
    if (!stale()) main.removeAttribute("aria-busy");
  }
  disconnected();
  connectionMessage.textContent = "This page may be out of date. Retry to refresh it.";
}

/** Draws the page at the URL: `redraw`, when it was just read, or one shown from memory and read again behind, or else a new read. */
async function route(restored?: Shown<"settings"> | null, redraw?: Page): Promise<void> {
  connection.remove();
  refreshInPlace = undefined;
  const seq = ++routeSeq;
  const stale = () => seq !== routeSeq;
  const here = window.location.pathname + window.location.search;
  const kept = restored === undefined && !first && !redraw ? client.keptPage(here) : undefined;
  let drawn = kept && { path: here, page: kept };
  let missed = !!kept;
  recheck = () => { missed = true; };
  let ahead: string[] = [];
  main.setAttribute("aria-busy", "true");
  main.classList.toggle("waiting", !kept);
  if (!redraw) shell.hideSnack();
  try {
    if (restored === null) return showMessage("Backup restored", "Settings could not refresh. Reload to see the restored data.");
    const initial = first?.page;
    const page = restored ?? initial ?? redraw ?? kept ?? await client.page(here, stale);
    first = undefined;
    if (stale()) return;
    typed = false;
    const { budgets } = page;
    current = "budget" in page ? page.budget : undefined;
    shell.setBudgets(budgets, current);
    shell.setAccounts("accounts" in page ? page.accounts : null);
    if (page.kind === "settings") {
      const settings = settingsPage(client, page.backups, page.settings, refreshBackupWarning, route);
      main.replaceChildren(settings.root);
      refreshInPlace = checked => reportFailure(settings.refresh().then(() => checked(true)), () => checked(false));
      document.title = "Settings · Bucketeer";
      return;
    }
    if (budgets.length === 0) {
      if (window.location.pathname !== "/") window.history.replaceState(null, "", "/");
      showFirstRun();
      return;
    }
    shell.setSection(page.section);
    if (page.kind === "missing") {
      if (current) showMessage("Account not found", "That account does not exist in this budget.", false);
      else showMessage("Budget not found", "That budget does not exist.", false);
      return;
    }

    // The server chose the budget for "/" and replaced a bad month. The URL leaves out the current month.
    const { budget, range, month } = page;
    thisMonth = range.current;
    chosenMonth = month;
    const path = page.kind === "register" ? accountPath(budget.id, page.account.id) : sectionPath(budget.id, page.kind);
    const url = path + monthQuery(month);
    if (url !== here) window.history.replaceState(null, "", url);
    if (page === initial) client.keepPage(url, page);
    drawn = { path: url, page };
    // The other tab and the other budgets, so opening one doesn't wait for the network.
    ahead = [sectionPath(budget.id, "buckets"), sectionPath(budget.id, "accounts"),
      ...budgets.filter(({ id }) => id !== budget.id).map(({ id }) => sectionPath(id, page.section))].map(next => next + monthQuery(month));
    // A refresh reads the same month, even if the current month has changed since.
    const target = `${path}?month=${month}`;
    const reread = <K extends Page["kind"]>() => client.page(target, stale) as Promise<Shown<K>>;
    const header = monthHeader(range, month);

    if (page.kind === "register") {
      let data: Shown<"register"> = page;
      let revision = 0;
      const register = createRegisterPage({
        client,
        account: page.account,
        snack: shell.showSnack,
        monthHeader: header.root,
        month,
        range,
        past: month < range.current,
        today: range.today,
        refresh,
        checkingSave: () => { if (!stale()) connection.remove(); },
      });

      function refresh(snapshot: RegisterSnapshot | undefined, checked?: (ok: boolean) => void, conflict = false): boolean {
        if (stale()) {
          recheck();
          checked?.(false);
          return false;
        }
        // A manual read must not cancel the automatic retries for a confirmed write.
        // A conflict invalidates any in-flight read that predates the other tab's change.
        const version = checked && !conflict ? revision : ++revision;
        const superseded = () => stale() || version !== revision;
        let logged = false;
        function draw(next: typeof data): boolean {
          try {
            register.render(next, !!checked);
            shell.setAccounts(next.accounts);
            data = next;
            return true;
          } catch (error) {
            // A broken render is a bug. Don't log it again on every retry.
            if (!logged) console.error(error);
            logged = true;
            return false;
          }
        }
        const account = snapshot?.accounts.find((candidate) => candidate.id === data.account.id);
        const drawn = !!snapshot && !!account && draw({ ...data, ...snapshot, account });

        // Retry only reads. A newer write or route owns the screen, even if an old request finishes last.
        const delays = [1000, 3000, 8000];
        async function read(attempt: number): Promise<void> {
          if (superseded()) return checked?.(false);
          const result = await reread<"register">().catch(() => null);
          if (superseded()) return checked?.(false);
          const refreshed = !!result && draw(result);
          if (refreshed && checked && !await register.checkReconcile().catch(() => false)) return checked(false);
          if (superseded()) return checked?.(false);
          if (refreshed) {
            register.refreshWarning("clear");
            if (!checked) connection.remove();
            return checked?.(true);
          }
          if (checked) return checked(false);
          if (attempt === 0) register.refreshWarning("retrying");
          const delay = delays[attempt];
          if (delay === undefined) register.refreshWarning("failed");
          else window.setTimeout(() => reportFailure(read(attempt + 1), showProblem), delay);
        }
        reportFailure(read(0), showProblem);
        return drawn;
      }
      refreshInPlace = checked => refresh(undefined, checked);
      register.render(page);
      main.replaceChildren(register.root);
      restoreMonthFocus(header);
      document.title = `${page.account.name} · ${budget.name} · Bucketeer`;
      return;
    }

    // A save's page replaces any read still on its way, even one that finishes later.
    let revision = 0;
    let activity: HTMLElement | null = null;
    function showRecent(root: HTMLElement, { recent, accounts, table }: Shown<"accounts" | "buckets">) {
      activity?.remove();
      activity = recentActivity({ transactions: recent, accounts, table, showAccount: page.kind === "accounts" });
      if (activity) root.append(activity);
    }

    if (page.kind === "buckets") {
      const buckets = createBucketsPage({
        client: client.bucketUpdates(target),
        budget,
        monthHeader: header.root,
        thisMonth: range.current,
        snack: shell.showSnack,
        announce: shell.announce,
        async reload(reconnecting, saved) {
          const version = saved === undefined ? revision : ++revision;
          const next = saved === undefined ? await reread<"buckets">() : saved;
          if (stale()) recheck();
          if (!next || stale() || version !== revision) throw new Error("This page has changed.");
          try {
            shell.setAccounts(next.accounts);
            showRecent(buckets.root, next);
            if (!reconnecting) connection.remove();
          } catch (error) {
            // A failure drawing what was read is a bug; the page reports it like a failed read.
            console.error(error);
            throw error;
          }
          return { table: next.table, month: next.view };
        },
      });
      buckets.render({ table: page.table, month: page.view });
      refreshInPlace = checked => reportFailure(buckets.reconnect().then(checked), () => checked(false));
      showRecent(buckets.root, page);
      main.replaceChildren(buckets.root);
      restoreMonthFocus(header);
      document.title = `Buckets · ${budget.name} · Bucketeer`;
      return;
    }

    const accounts = createAccountsPage({
      client: client.accountUpdates(target),
      budget,
      monthHeader: header.root,
      today: range.today,
      snack: shell.showSnack,
      navigate: (target) => reportFailure(navigate(target), showProblem),
      refresh(next) {
        revision++;
        if (stale()) recheck();
        else if (refreshAccounts(next)) connection.remove();
        else accounts.note("Your change was saved, but the accounts could not refresh. Reload to see it.");
      },
    });
    function refreshAccounts(next: Shown<"accounts"> | null): boolean {
      if (!next || stale()) return false;
      try {
        shell.setAccounts(next.accounts);
        accounts.render(next.accounts, next.balances);
        showRecent(accounts.root, next);
        accounts.note(null);
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    }
    accounts.render(page.accounts, page.balances);
    refreshInPlace = checked => {
      const version = revision;
      reportFailure(reread<"accounts">().then(next => checked(version === revision && refreshAccounts(next))), () => checked(false));
    };
    showRecent(accounts.root, page);
    main.replaceChildren(accounts.root);
    restoreMonthFocus(header);
    document.title = `Accounts · ${budget.name} · Bucketeer`;
  } catch (error) {
    if (stale()) return;
    shell.setAccounts(null);
    if (restored) {
      console.error(error);
      return showMessage("Backup restored", "Settings could not refresh. Reload to see the restored data.");
    }
    if (error instanceof ApiError && (error.code === "recovery" || error.code === "upgrade_waiting")) {
      startupScreen(client, main, error.code, error.message);
      return;
    }
    if (error instanceof ApiError && error.code === "unreachable") {
      main.replaceChildren(el("div", { class: "page" }, el("h1", {}, "Could not load")));
      document.title = "Could not load · Bucketeer";
      main.prepend(connection);
      healthOnly = false;
    } else showMessage("Could not load", messageOf(error));
  } finally {
    if (!stale()) {
      main.classList.remove("waiting");
      if (!kept) main.removeAttribute("aria-busy");
      const shown = drawn;
      if (shown) {
        recheck = () => reportFailure(confirmPage(shown.path, shown.page, stale), showProblem);
        if (missed) recheck();
      }
      refreshBackupWarning();
      for (const path of ahead) client.readAhead(path);
    }
  }
}

window.addEventListener("popstate", () => {
  // Keep the owning page alive until the request can report its outcome.
  const busy = document.querySelector<HTMLFormElement>('dialog.sheet[open] form[aria-busy="true"]');
  if (busy) {
    window.history.pushState(null, "", busy.action);
    return;
  }
  // Sheets live outside main and would otherwise stay open over the previous page.
  for (const sheet of document.querySelectorAll<HTMLDialogElement>("dialog.sheet[open]")) sheet.close();
  reportFailure(route(), showProblem);
});
reportFailure(route(), showProblem);
