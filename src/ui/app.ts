// Entry point: routing and loading. The History API drives the pages:
//   /settings                  -> server-wide settings
//   /                          -> the last-used (or first) budget's Buckets page, or the first-run card
//   /budgets/<id>/accounts     -> the Accounts page
//   /budgets/<id>/accounts/<accountId> -> that account's register
//   /budgets/<id>/buckets      -> the Buckets page
// The Accounts and Buckets pages take ?month=YYYY-MM (absent for the current month); in-app links keep the chosen month.
import { startupScreen } from "./startup.js";
import { ApiError, createClient } from "../client.js";
import type { Account, BucketTable, Budget, MonthRange, RegisterSnapshot, Transaction } from "../core/index.js";
import { createAccountsPage } from "./accounts.js";
import { createBucketsPage } from "./buckets.js";
import { byId, el, icon, messageOf, reportFailure, setNote } from "./dom.js";
import { createMonthHeader } from "./month-header.js";
import { createRegisterPage } from "./register.js";
import { RECENT_LIMIT, recentActivity } from "./recent-activity.js";
import { settingsPage } from "./settings.js";
import { field, openSheet, textInput } from "./sheet.js";
import { accountsPath, createShell, sectionPath } from "./shell.js";
import type { Section } from "./shell.js";

let reloading = false;
const client = createClient(window.location.origin, (restored) => {
  if (reloading) return;
  reloading = true;
  const notice = el("dialog", { class: "restore-notice", role: "alertdialog" },
    el("strong", {}, restored ? "Bucketeer was restored from a backup" : "Bucketeer needs to reload the latest data"), el("div", {}, "Reloading…"));
  document.body.append(notice);
  notice.showModal();
  window.setTimeout(() => window.location.reload(), 2000);
}, disconnected);
const main = byId("main");
const budgetKey = "bucketeer-budget";
let routeSeq = 0;
let current: Budget | undefined;
// The month chosen on a month header and the server's current month, kept while moving between pages.
let chosenMonth: string | undefined;
let thisMonth: string | undefined;
// The header control that chose the month, refocused once the new month has drawn.
let monthFocus: "previous" | "next" | "picker" | undefined;

function lastUsedBudget(): string | undefined {
  try {
    return window.localStorage.getItem(budgetKey) ?? undefined;
  } catch {
    return undefined;
  }
}

function rememberBudget(id: string): void {
  try {
    window.localStorage.setItem(budgetKey, id);
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the route still works.
  }
}

const shell = createShell({
  navigate: (path) => reportFailure(navigate(path), showProblem),
  newBudget: () => openBudgetSheet(),
  renameBudget: () => { if (current) openBudgetSheet(current); },
  undoFailed: showProblem,
});

interface Side {
  accounts: Account[];
}

/** The sidebar's figures: every account. Ready to assign lives in the Buckets page's summary strip. */
async function loadSide(budgetId: string): Promise<Side> {
  return { accounts: await client.listAccounts(budgetId) };
}

function showSide(side: Side | null): void {
  shell.setAccounts(side?.accounts ?? null);
}

/** The query that carries the chosen month, or "" for the current month. */
const monthQuery = (month: string | undefined) => month && month !== thisMonth ? `?month=${month}` : "";

/** Routes to a path; a path without a query keeps the chosen month. */
async function navigate(path: string): Promise<void> {
  const target = path === "/settings" || path.includes("?") ? path : `${path}${monthQuery(chosenMonth)}`;
  if (target !== window.location.pathname + window.location.search) window.history.pushState(null, "", target);
  await route();
}

/** The URL's month if it is inside the range, else the current month; a bad one is dropped from the URL. */
function monthFromUrl(range: MonthRange): string {
  const current = range.current;
  thisMonth = current;
  const requested = new URLSearchParams(window.location.search).get("month");
  const valid = requested !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(requested) && requested >= range.first && requested <= range.last;
  if (requested !== null && (!valid || requested === current)) window.history.replaceState(null, "", window.location.pathname);
  chosenMonth = valid ? requested : current;
  return chosenMonth;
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

async function route(): Promise<void> {
  connection.remove();
  refreshInPlace = undefined;
  const seq = ++routeSeq;
  const stale = () => seq !== routeSeq;
  main.setAttribute("aria-busy", "true");
  shell.hideSnack();
  const path = window.location.pathname.replace(/\/+$/, "") || "/";

  try {
    const budgets = await client.listBudgets();
    if (stale()) return;
    if (path === "/settings") {
      current = undefined;
      shell.setBudgets(budgets, undefined);
      showSide(null);
      const [state, settings] = await Promise.all([client.listBackups(), client.backupSettings()]);
      if (stale()) return;
      const page = settingsPage(client, state, settings, refreshBackupWarning);
      main.replaceChildren(page.root);
      refreshInPlace = checked => reportFailure(page.refresh().then(() => checked(true)), () => checked(false));
      document.title = "Settings · Bucketeer";
      return;
    }
    if (budgets.length === 0) {
      current = undefined;
      shell.setBudgets(budgets, undefined);
      showSide(null);
      if (path !== "/") window.history.replaceState(null, "", "/");
      showFirstRun();
      return;
    }

    let id: string | undefined;
    let section: Section = path === "/" ? "buckets" : "accounts";
    let accountId: string | undefined;
    const match = /^\/budgets\/([^/]+)\/(?:(buckets)|accounts(?:\/([^/]+))?)$/.exec(path);
    if (match) {
      section = match[2] ? "buckets" : "accounts";
      try {
        id = decodeURIComponent(match[1]!);
        if (match[3] !== undefined) accountId = decodeURIComponent(match[3]);
      } catch {
        id = "";
      }
    }
    if (id === undefined) {
      const target = budgets.find((budget) => budget.id === lastUsedBudget()) ?? budgets[0]!;
      window.history.replaceState(null, "", sectionPath(target.id, section) + window.location.search);
      id = target.id;
    }
    current = budgets.find((budget) => budget.id === id);
    shell.setBudgets(budgets, current);
    shell.setSection(section);
    if (!current) {
      showSide(null);
      showMessage("Budget not found", "That budget does not exist.", false);
      return;
    }
    const budget = current;
    rememberBudget(budget.id);

    if (accountId !== undefined) {
      const side = await loadSide(budget.id);
      if (stale()) return;
      showSide(side);
      const account = side.accounts.find((candidate) => candidate.id === accountId);
      if (!account) {
        showMessage("Account not found", "That account does not exist in this budget.", false);
        return;
      }
      const range = await client.monthRange(budget.id);
      if (stale()) return;
      const month = monthFromUrl(range);
      const load = async () => {
        const [register, table, payees] = await Promise.all([client.accountMonth(account.id, month), client.listBucketTable(budget.id), client.payees(budget.id)]);
        return { register, table, payees };
      };
      let data = await load();
      if (stale()) return;
      const header = monthHeader(range, month);
      let revision = 0;
      const page = createRegisterPage({
        client,
        account,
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
          checked?.(false);
          return false;
        }
        // A manual read must not cancel the automatic retries for a confirmed write.
        // A conflict invalidates any in-flight read that predates the other tab's change.
        const version = checked && !conflict ? revision : ++revision;
        const superseded = () => stale() || version !== revision;
        let logged = false;
        function draw(accounts: Account[], next: typeof data): boolean {
          const current = accounts.find((candidate) => candidate.id === accountId);
          if (!current) return false;
          try {
            page.render({ ...next, accounts, account: current }, !!checked);
            showSide({ accounts });
            data = next;
            return true;
          } catch (error) {
            // A broken render is a bug. Don't log it again on every retry.
            if (!logged) console.error(error);
            logged = true;
            return false;
          }
        }
        const drawn = !!snapshot && draw(snapshot.accounts, { ...data, register: snapshot.register });

        // Retry only reads. A newer write or route owns the screen, even if an old request finishes last.
        const delays = [1000, 3000, 8000];
        async function read(attempt: number): Promise<void> {
          if (superseded()) return checked?.(false);
          const result = await Promise.all([loadSide(budget.id), load()]).catch(() => null);
          if (superseded()) return checked?.(false);
          const refreshed = !!result && draw(result[0].accounts, result[1]);
          if (refreshed && checked && !await page.checkReconcile().catch(() => false)) return checked(false);
          if (superseded()) return checked?.(false);
          if (refreshed) {
            page.refreshWarning("clear");
            if (!checked) connection.remove();
            return checked?.(true);
          }
          if (checked) return checked(false);
          if (attempt === 0) page.refreshWarning("retrying");
          const delay = delays[attempt];
          if (delay === undefined) page.refreshWarning("failed");
          else window.setTimeout(() => reportFailure(read(attempt + 1), showProblem), delay);
        }
        reportFailure(read(0), showProblem);
        return drawn;
      }
      refreshInPlace = checked => refresh(undefined, checked);
      page.render({ account, accounts: side.accounts, ...data });
      main.replaceChildren(page.root);
      restoreMonthFocus(header);
      document.title = `${account.name} · ${budget.name} · Bucketeer`;
      return;
    }

    const loadRecent = () => client.recentTransactions(budget.id, RECENT_LIMIT);
    let activity: HTMLElement | null = null;
    function showRecent(root: HTMLElement, options: { transactions: Transaction[]; accounts: Account[]; table: BucketTable }) {
      activity?.remove();
      activity = recentActivity({ ...options, showAccount: section === "accounts" });
      if (activity) root.append(activity);
    }

    if (section === "buckets") {
      const [side, range, recent] = await Promise.all([loadSide(budget.id), client.monthRange(budget.id), loadRecent()]);
      if (stale()) return;
      const month = monthFromUrl(range);
      const load = async () => {
        const [table, view] = await Promise.all([client.listBucketTable(budget.id), client.bucketMonth(budget.id, month)]);
        return { table, month: view };
      };
      const first = await load();
      if (stale()) return;
      const header = monthHeader(range, month);
      const page = createBucketsPage({
        client,
        budget,
        monthHeader: header.root,
        thisMonth: range.current,
        snack: shell.showSnack,
        announce: shell.announce,
        async reload(reconnecting) {
          const [next, data, transactions] = await Promise.all([loadSide(budget.id), load(), reconnecting ? loadRecent() : undefined]);
          if (stale()) throw new Error("This page has changed.");
          try {
            showSide(next);
            if (transactions) showRecent(page.root, { transactions, accounts: next.accounts, table: data.table });
            else connection.remove();
          } catch (error) {
            // A failure drawing what was read is a bug; the page reports it like a failed read.
            console.error(error);
            throw error;
          }
          return data;
        },
      });
      showSide(side);
      page.render(first);
      refreshInPlace = checked => reportFailure(page.reconnect().then(checked), () => checked(false));
      showRecent(page.root, { transactions: recent, accounts: side.accounts, table: first.table });
      main.replaceChildren(page.root);
      restoreMonthFocus(header);
      document.title = `Buckets · ${budget.name} · Bucketeer`;
      return;
    }

    const [side, range] = await Promise.all([loadSide(budget.id), client.monthRange(budget.id)]);
    if (stale()) return;
    const month = monthFromUrl(range);
    const [balances, recent, table] = await Promise.all([
      client.accountBalances(budget.id, month), loadRecent(), client.listBucketTable(budget.id)]);
    if (stale()) return;
    const header = monthHeader(range, month);
    const page = createAccountsPage({
      client,
      budget,
      monthHeader: header.root,
      today: range.today,
      snack: shell.showSnack,
      navigate: (target) => reportFailure(navigate(target), showProblem),
      async refresh() {
        if (await refreshAccounts()) connection.remove();
        else if (!stale()) page.note("Your change was saved, but the accounts could not refresh. Reload to see it.");
      },
    });
    async function refreshAccounts(reconnecting = false): Promise<boolean> {
      const result = await Promise.all([
        loadSide(budget.id), client.accountBalances(budget.id, month),
        reconnecting ? loadRecent() : undefined, reconnecting ? client.listBucketTable(budget.id) : undefined,
      ]).catch(() => null);
      if (!result || stale()) return false;
      const [next, totals, transactions, nextTable] = result;
      try {
        showSide(next);
        page.render(next.accounts, totals);
        if (transactions && nextTable) showRecent(page.root, { transactions, accounts: next.accounts, table: nextTable });
        page.note(null);
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    }
    showSide(side);
    page.render(side.accounts, balances);
    refreshInPlace = checked => reportFailure(refreshAccounts(true).then(checked), () => checked(false));
    showRecent(page.root, { transactions: recent, accounts: side.accounts, table });
    main.replaceChildren(page.root);
    restoreMonthFocus(header);
    document.title = `Accounts · ${budget.name} · Bucketeer`;
  } catch (error) {
    if (stale()) return;
    showSide(null);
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
      main.removeAttribute("aria-busy");
      refreshBackupWarning();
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
await route();
