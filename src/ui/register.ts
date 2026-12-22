// An account's page: its balance, then the register (newest first, with running balances). On desktop the
// always-ready entry row sits at the top and clicking a row edits it in place; on a phone a bottom sheet
// does both. Every add, edit and delete offers Undo.
import type { createClient } from "../client.js";
import { ApiError } from "../client.js";
import type { Account, AccountMonth, BucketTable, CategoryInput, NewTransactionInput, PayeeHistory, RegisterSnapshot, RegisterTransaction, SavedTransaction, Transaction, TransactionEditInput } from "../core/index.js";
import { formatMoney, parseMoney } from "../core/money.js";
import { lastDayOf } from "../core/months.js";
import { BudgetError } from "../core/types.js";
import { categoryDot, categoryLabel, categoryPicker, sameCategory, transferLabel } from "./category-picker.js";
import type { CategoryPicker } from "./category-picker.js";
import { el, icon, messageOf, reportFailure, setNote } from "./dom.js";
import { moneyInput, returnFocusOnClose, segmented, showSheet, uid } from "./sheet.js";
import { SplitError, splitLines } from "./split-lines.js";
import type { SplitLines } from "./split-lines.js";

interface RegisterContext {
  client: ReturnType<typeof createClient>;
  account: Account;
  snack(message: string, undo: () => Promise<void>): void;
  /** Show the write's balances immediately, then refresh the whole register. */
  refresh(snapshot: RegisterSnapshot | undefined, checked?: (ok: boolean) => void): boolean;
  checkingSave(): void;
  /** The month header; the summary and the register show its month. */
  monthHeader: HTMLElement;
  /** The month shown, "YYYY-MM". */
  month: string;
  range: { first: string; last: string };
  /** Whether the month is before the current one. */
  past: boolean;
  /** The server's today, "YYYY-MM-DD": new entries default to it, not the viewer's clock (ADR-0007). */
  today: string;
}

interface RegisterData {
  account: Account;
  /** The month's transactions and the account's balance at its end. */
  register: AccountMonth;
  table: BucketTable;
  payees: PayeeHistory[];
  /** Every account in the budget, closed ones included, with today's balances. */
  accounts: Account[];
}

const columns = ["Cleared", "Date", "Payee", "Category", "Memo", "Amount", "Balance"] as const;
const columnClass = ["cleared", "date", "payee", "cat", "memo", "amt", "bal"] as const;
const MINUS = "−";
const phone = window.matchMedia("(max-width: 760px)");

/** "2026-11-14" -> "Nov 14", read as a calendar date so no time zone can shift it. */
function shortDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, day).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const fieldOf = (error: unknown) => error instanceof ApiError || error instanceof BudgetError ? error.field : undefined;

/** What a snackbar calls a transaction: its payee, or its amount when it has none. */
const describe = (transaction: { payee: string; amount: number }) => transaction.payee || formatMoney(transaction.amount, { symbol: true });

/** The fields that re-create a deleted transaction. */
const fieldsOf = (transaction: Transaction): NewTransactionInput => ({
  cleared: transaction.cleared, date: transaction.date, payee: transaction.payee, memo: transaction.memo, amount: transaction.amount, category: transaction.category,
});

type Sign = -1 | 1;

/**
 * The fields shared by the desktop entry row, the in-place editor and the phone sheet: payee (whose history
 * fills in the category), category, memo, date and an amount with its sign. Typing - or + in the amount
 * flips the sign; Income turns it to +.
 */
interface Draft {
  date: HTMLInputElement;
  payee: HTMLInputElement;
  picker: CategoryPicker;
  memo: HTMLInputElement;
  cleared: HTMLInputElement;
  amount: HTMLInputElement;
  /** A split's lines; shown while the category is Split. */
  splits: SplitLines;
  sign(): Sign;
  setSign(sign: Sign): void;
  load(transaction: RegisterTransaction | null, keepDate?: boolean): void;
  /** The values to save, payee and memo trimmed, or a thrown error naming the field at fault. */
  read(): { cleared: boolean; date: string; payee: string; memo: string; amount: number; category: CategoryInput };
  /** For a transfer, the other account's balance before → after this transaction; hidden otherwise. */
  preview: HTMLElement;
  mark(field: string | undefined): void;
  clearMarks(): void;
}

class DraftError extends Error {
  constructor(message: string, public readonly field: string) {
    super(message);
  }
}

/**
 * Where a transfer can go from this account: every other open account, the likeliest first (from checking, the
 * card; from anything else, checking), otherwise in account order.
 */
function transferTargets(accounts: readonly Account[], self: Account): Account[] {
  const rank = (other: Account) => self.type === "checking" ? (other.type === "credit-card" ? 0 : 1) : (other.type === "checking" ? 0 : 1);
  return accounts.filter((other) => !other.closed && other.id !== self.id)
    .map((other, index) => ({ other, index }))
    .sort((a, b) => rank(a.other) - rank(b.other) || a.index - b.index)
    .map(({ other }) => other);
}

function createDraft(config: {
  table: () => BucketTable;
  accounts: () => readonly Account[];
  transferAccounts: () => readonly Account[];
  payees: () => PayeeHistory[];
  payeeList: string;
  /** The date a new draft starts on. */
  defaultDate: () => string;
  inputClass: string;
  inline: boolean;
  onSign: (sign: Sign) => void;
}): Draft {
  const total = (): number | null => {
    try {
      return Math.abs(parseMoney(amount.value));
    } catch {
      return null;
    }
  };
  const splits = splitLines({ table: config.table, total, phone: config.inline });
  let sign: Sign = -1;
  let categoryChosen = false;
  let loaded: RegisterTransaction | null = null;
  const preview = el("div", { class: "xfer-prev", hidden: true });
  const input = (name: string, attrs: Record<string, string> = {}) =>
    el("input", { class: config.inputClass, name, "aria-label": name[0]!.toUpperCase() + name.slice(1), autocomplete: "off", ...attrs });
  const cleared = input("cleared", { type: "checkbox", class: config.inline ? "clear-switch" : "clear-tick" });
  if (config.inline) cleared.setAttribute("role", "switch");
  const date = input("date", { type: "date", class: `${config.inputClass} num` });
  const payee = input("payee", { type: "text", maxlength: "120", list: config.payeeList });
  const memo = input("memo", { type: "text", maxlength: "500" });
  const amount = input("amount", { type: "text", inputmode: "decimal", class: `${config.inputClass} num amt-in`, "aria-label": "Amount, money out" });
  const setSign = (next: Sign) => {
    sign = next;
    amount.setAttribute("aria-label", `Amount, ${sign > 0 ? "money in" : "money out"}`);
    config.onSign(sign);
    paintPreview();
  };
  const picker = categoryPicker({
    label: "Category",
    table: config.table,
    accounts: config.accounts,
    transferAccounts: config.transferAccounts,
    value: null,
    inline: config.inline,
    inputClass: `${config.inputClass} has-chev`,
    onPick: (category) => {
      categoryChosen = true;
      if (category.kind === "income") setSign(1);
      paintPreview();
      if (category.kind !== "split") {
        splits.close();
        return;
      }
      if (!splits.isOpen()) splits.open();
      // The total comes first; then the lines.
      queueMicrotask(() => (total() ? splits.first() ?? amount : amount).focus());
    },
  });

  // "Visa −412.09 → 0.00": the other account's balance now (without this transfer, when editing it) and after.
  function paintPreview(): void {
    const category = picker.value();
    const other = category?.kind === "transfer" ? config.accounts().find((account) => account.id === category.accountId) : undefined;
    preview.hidden = !other;
    if (!other) return preview.replaceChildren();
    let cents = 0;
    try {
      cents = amount.value.trim() ? Math.abs(parseMoney(amount.value)) * sign : 0;
    } catch {
      // An amount that doesn't parse yet previews as nothing moving.
    }
    const before = other.balance + (loaded?.category.kind === "transfer" && loaded.category.accountId === other.id ? loaded.amount : 0);
    preview.replaceChildren(icon("xfer", "sm"),
      el("span", {}, `${other.name} `, el("span", { class: "num" }, formatMoney(before)), " → ", el("strong", { class: "num" }, formatMoney(before - cents))));
  }
  amount.addEventListener("input", paintPreview);

  amount.addEventListener("keydown", (event) => {
    if (event.key !== "-" && event.key !== "+") return;
    event.preventDefault();
    setSign(event.key === "+" ? 1 : -1);
  });
  // A pasted or autofilled leading sign sets the sign too.
  amount.addEventListener("input", () => {
    const match = /^\s*([-+−])/.exec(amount.value);
    if (match) {
      setSign(match[1] === "+" ? 1 : -1);
      amount.value = amount.value.replace(/^\s*[-+−]\s*/, "");
    }
    splits.update();
  });
  payee.addEventListener("input", () => {
    if (categoryChosen) return;
    const key = payee.value.trim().toLowerCase();
    const known = key ? config.payees().find((entry) => entry.payee.toLowerCase() === key) : undefined;
    if (!known) return;
    const category = known.category;
    // History never offers an archived bucket, or a transfer to an account that isn't offered.
    const active = (bucketId: string) => config.table().buckets.some((bucket) => bucket.id === bucketId && !bucket.archived);
    if (category.kind === "bucket" && !active(category.bucketId)) return;
    if (category.kind === "split" && !category.lines.every((line) => active(line.bucketId))) return;
    if (category.kind === "transfer" && !config.transferAccounts().some((account) => account.id === category.accountId)) return;
    picker.set(category);
    if (category.kind === "income") setSign(1);
    paintPreview();
    // A remembered split brings back its buckets, without amounts.
    if (category.kind === "split") splits.open(category.lines.map((line) => ({ bucketId: line.bucketId, amount: null })));
    else splits.close();
  });

  const fields: Record<string, HTMLInputElement> = { date, payee, memo, amount, cleared, category: picker.input };
  const draft: Draft = {
    date, payee, picker, memo, cleared, amount, splits, preview,
    sign: () => sign,
    setSign,
    load(transaction, keepDate = false) {
      categoryChosen = !!transaction;
      loaded = transaction;
      cleared.checked = transaction?.cleared ?? false;
      payee.value = transaction?.payee ?? "";
      memo.value = transaction?.memo ?? "";
      amount.value = transaction ? formatMoney(Math.abs(transaction.amount)).replaceAll(",", "") : "";
      if (transaction) date.value = transaction.date;
      else if (!keepDate || !date.value) date.value = config.defaultDate();
      picker.set(transaction?.category ?? null);
      const category = transaction?.category;
      if (category?.kind === "split") splits.open(category.lines.map((line) => ({ bucketId: line.bucketId, amount: Math.abs(line.amount), memo: line.memo })));
      else splits.close();
      setSign(transaction && transaction.amount > 0 ? 1 : -1);
      paintPreview();
      draft.clearMarks();
    },
    read() {
      let cents: number;
      try {
        cents = Math.abs(parseMoney(amount.value));
      } catch (error) {
        throw new DraftError(messageOf(error), "amount");
      }
      const chosen = picker.value();
      if (!chosen) throw new DraftError("Choose a category.", "category");
      const category: CategoryInput = chosen.kind === "split" ? { kind: "split", lines: splits.read(sign) } : chosen;
      // Trimmed as the server trims them, so spaces alone never count as an edit.
      return { cleared: cleared.checked, date: date.value, payee: payee.value.trim(), memo: memo.value.trim(), amount: cents * sign, category };
    },
    mark(field) {
      const target = field ? fields[field] : undefined;
      target?.setAttribute("aria-invalid", "true");
    },
    clearMarks() {
      for (const field of Object.values(fields)) field.removeAttribute("aria-invalid");
    },
  };
  return draft;
}

/** The changed fields of an edit, and the old values that undo it. */
function diff(before: RegisterTransaction, after: ReturnType<Draft["read"]>): { changes: TransactionEditInput; previous: TransactionEditInput } {
  const changes: TransactionEditInput = {};
  const previous: TransactionEditInput = {};
  for (const key of ["cleared", "date", "payee", "memo", "amount"] as const) {
    if (after[key] !== before[key]) {
      (changes as Record<string, unknown>)[key] = after[key];
      (previous as Record<string, unknown>)[key] = before[key];
    }
  }
  if (!sameCategory(after.category, before.category)) {
    changes.category = after.category;
    previous.category = before.category;
  }
  return { changes, previous };
}

export function createRegisterPage(ctx: RegisterContext) {
  const { client } = ctx;
  let account = ctx.account;
  let table: BucketTable = { groups: [], buckets: [] };
  let accounts: Account[] = [];
  const draftData = { table: () => table, accounts: () => accounts, transferAccounts: () => transferTargets(accounts, account) };
  let payees: PayeeHistory[] = [];
  let transactions: RegisterTransaction[] = [];
  let editing: { id: string; node: HTMLElement; draft: Draft; save: DraftSave } | null = null;
  let highlightId: string | null = null;
  let highlightTimer: number | undefined;

  const heading = el("h1", {}, account.name);
  const balance = el("p", { class: "figure num" });
  // New entries start today, or on a past month's last day; that day's balance is the summary's.
  let bankDate: string | undefined;
  const defaultDate = () => bankDate ?? (ctx.past ? lastDayOf(ctx.month) : ctx.today);
  const summaryLabel = ctx.past ? `Balance on ${shortDate(lastDayOf(ctx.month))}` : "Balance";
  const cleared = el("p", { class: "num" });
  const uncleared = el("p", { class: "num" });
  const summary = el("div", { class: "acct-summary card" },
    el("div", { class: "closing" }, el("p", { class: "label" }, summaryLabel), balance),
    el("div", {}, el("p", { class: "label" }, "Cleared"), cleared),
    el("div", {}, el("p", { class: "label" }, "Uncleared"), uncleared));
  const note = el("div", { class: "note", role: "alert" });
  let refreshNotice: ChildNode | null = null;
  const payeeListId = uid("payees");
  const payeeList = el("datalist", { id: payeeListId });

  const signButton = (draft: () => Draft) => {
    const button = el("button", { class: "sign", type: "button", tabindex: "-1", "aria-label": "Outflow, switch" }, MINUS);
    button.addEventListener("click", () => draft().setSign(draft().sign() > 0 ? -1 : 1));
    return button;
  };
  const paintSign = (button: HTMLButtonElement, sign: Sign) => {
    button.textContent = sign > 0 ? "+" : MINUS;
    button.classList.toggle("in", sign > 0);
    button.setAttribute("aria-label", `${sign > 0 ? "Inflow" : "Outflow"}, switch`);
  };

  /** A desktop row of fields aligned with the register's columns. */
  function rowEditor(kind: "new" | "edit"): { node: HTMLFormElement; draft: Draft; footer: HTMLElement } {
    let sign!: HTMLButtonElement;
    const draft = createDraft({
      ...draftData, payees: () => payees, payeeList: payeeListId, defaultDate, inputClass: "cin", inline: false,
      onSign: (next) => { if (sign) paintSign(sign, next); },
    });
    sign = signButton(() => draft);
    const cell = (index: number, child: HTMLElement) => el("div", { class: `c ${columnClass[index]}` }, child);
    const footer = el("div", { class: "efoot" }, draft.preview);
    const node = el("form", { class: `editor ${kind === "new" ? "entry" : "edit"}`, novalidate: true, "aria-label": kind === "new" ? "New transaction" : "Edit transaction" },
      el("div", { class: "erow" }, cell(0, draft.cleared), cell(1, draft.date), cell(2, draft.payee), cell(3, draft.picker.root), cell(4, draft.memo),
        cell(5, el("div", { class: "amt-wrap" }, sign, draft.amount)), el("div", { class: "c bal" })),
      draft.splits.root,
      footer);
    node.addEventListener("submit", (event) => event.preventDefault());
    return { node, draft, footer };
  }

  // The always-ready entry row.
  const entryRow = rowEditor("new");
  const entry = entryRow.node;
  const entryDraft = entryRow.draft;
  const entrySave = draftSave(entry);
  entryDraft.load(null);

  const body = el("div", { role: "rowgroup", class: "rbody" });
  const end = el("div", { class: "reg-end num" });
  const tableNode = el("div", { class: "reg card", role: "table", "aria-label": `${account.name} register` },
    el("div", { role: "rowgroup" }, el("div", { role: "row", class: "rhead" },
      ...columns.map((name, index) => el("div", { role: "columnheader", class: `c ${columnClass[index]}` }, name)))),
    entry,
    body,
    end);
  const addButton = el("button", { class: "btn btn-primary", type: "button" }, icon("plus", "sm"), "New transaction");
  addButton.addEventListener("click", () => openPhoneSheet(null));
  const addbar = el("div", { class: "addbar" }, addButton);
  const root = el("div", { class: "page register" }, el("div", { class: "page-row" }, heading, ctx.monthHeader), summary, note, tableNode, addbar, payeeList);

  const bank = moneyInput(uid("bank"), "");
  const date = el("input", { class: "input num", type: "date", id: uid("date"), min: account.startingDate, max: ctx.today });
  const difference = el("strong", { class: "num", "aria-live": "polite" });
  const clearedBalance = el("strong", { class: "num" });
  const done = el("button", { class: "btn btn-primary", type: "button" }, "Done");
  const card = account.type === "credit-card";
  const direction = segmented("Card balance", [["owed", "Owed"], ["credit", "In credit"]], "owed", { onChange: updateDifference });
  const reconcile = el("div", { class: "acct-summary card reconcile", hidden: true },
    el("div", { class: "field" }, el("label", { for: bank.input.id }, "Bank balance"), bank.wrap),
    el("div", { class: "field" }, el("label", { for: date.id }, "Bank balance date"), date),
    card && direction.root,
    el("div", {}, el("p", { class: "label" }, "Cleared balance"), clearedBalance),
    el("div", { class: "difference" }, el("span", { class: "label" }, "Difference "), difference, done));
  const start = el("button", { class: "btn btn-quiet", type: "button" }, "Reconcile");
  summary.append(start);

  let monthRows: RegisterTransaction[] = [];
  let listVersion = 0;
  const retry = el("button", { class: "btn btn-quiet", type: "button" }, "Retry");
  retry.addEventListener("click", loadReconcile);

  function signedBalance(): number {
    const cents = parseMoney(bank.input.value);
    if (card && cents < 0) throw new Error("Enter a positive amount and choose Owed or In credit.");
    return card && direction.value() === "owed" ? -cents : cents;
  }

  function updateDifference(): void {
    clearedBalance.textContent = formatMoney(account.clearedBalance, { symbol: true });
    try {
      difference.textContent = formatMoney(signedBalance() - account.clearedBalance, { symbol: true });
    } catch {
      difference.textContent = "—";
    }
  }

  // Date changes and writes can overlap. Only the newest list belongs to the screen.
  async function checkReconcile(): Promise<boolean> {
    if (reconcile.hidden) return true;
    const version = ++listVersion;
    if (note.contains(retry)) setNote(note, null);
    const result = date.value && date.validity.valid ? await client.reconcileTransactions(account.id, date.value) : null;
    if (version !== listVersion) return false;
    transactions = result?.transactions ?? [];
    paint();
    return true;
  }

  function loadReconcile(): void {
    const read = checkReconcile();
    const version = listVersion;
    reportFailure(read, message => {
      if (version !== listVersion) return;
      transactions = [];
      paint();
      setNote(note, message);
      note.append(retry);
    });
  }

  function clearBankError(): void {
    bank.input.removeAttribute("aria-invalid");
    date.removeAttribute("aria-invalid");
    if (!note.contains(retry)) setNote(note, null);
  }

  function editingRow(): boolean {
    if (!editing) return false;
    setNote(note, "Save or cancel the transaction edit first.");
    editing.draft.payee.focus();
    return true;
  }

  start.addEventListener("click", () => {
    if (editingRow()) return;
    clearBankError();
    bank.input.value = "";
    date.value = ctx.today;
    direction.set("owed");
    if (entryDraft.date.value === defaultDate()) entryDraft.date.value = date.value;
    bankDate = date.value;
    summary.replaceWith(reconcile);
    reconcile.append(addbar);
    end.hidden = ctx.monthHeader.hidden = true;
    reconcile.hidden = false;
    transactions = [];
    paint();
    updateDifference();
    loadReconcile();
    bank.input.focus();
  });
  bank.input.addEventListener("input", () => {
    clearBankError();
    updateDifference();
  });
  date.addEventListener("input", () => {
    if (editingRow()) {
      date.value = bankDate ?? ctx.today;
      return;
    }
    clearBankError();
    if (date.validity.valid && date.value) {
      if (entryDraft.date.value === bankDate) entryDraft.date.value = date.value;
      bankDate = date.value;
    }
    loadReconcile();
  });
  done.addEventListener("click", () => {
    if (editingRow()) return;
    setNote(note, null);
    reportFailure(write(async () => {
      if (reconcile.hidden) return;
      if (bank.input.value.trim()) {
        let bankBalance;
        try {
          bankBalance = signedBalance();
        } catch (error) {
          bank.input.setAttribute("aria-invalid", "true");
          throw error;
        }
        const expected = bankBalance - account.clearedBalance;
        const result = await client.finishReconcile(account.id, { date: date.value, bankBalance }).catch(error => {
          const field = fieldOf(error);
          if (field === "date" || field === "amount") (field === "date" ? date : bank.input).setAttribute("aria-invalid", "true");
          throw error;
        });
        // A known gap may be left for later. An unexpected gap deserves a chance to review it.
        if (result.difference !== 0 && result.difference !== expected) {
          account = result.account;
          updateDifference();
          loadReconcile();
          setNote(note, "The cleared balance changed. Check the difference or choose Done to stop here.");
          return;
        }
      }
      ++listVersion;
      reconcile.hidden = true;
      reconcile.replaceWith(summary);
      tableNode.after(addbar);
      const oldDate = bankDate;
      bankDate = undefined;
      if (entryDraft.date.value === oldDate) entryDraft.date.value = defaultDate();
      end.hidden = ctx.monthHeader.hidden = false;
      transactions = monthRows;
      paint();
      ctx.refresh(undefined);
      start.focus();
    }).catch(error => {
      if (!uncertainChange(error, "Reconcile")) throw error;
    }), note);
  });

  function highlight(id: string): void {
    highlightId = id;
    window.clearTimeout(highlightTimer);
    highlightTimer = window.setTimeout(() => {
      highlightId = null;
      for (const row of body.querySelectorAll(".just-saved")) row.classList.remove("just-saved");
    }, 2600);
  }

  function uncertain(error: unknown): boolean {
    return error instanceof ApiError && (error.code === "unreachable" || error.code === "invalid_response");
  }

  function uncertainChange(error: unknown, action: string): boolean {
    if (!uncertain(error)) return false;
    showChangeWarning(action);
    return true;
  }

  // Both a failed read of the submitted day and a failed register refresh leave Retry live.
  function offerRetry(target: HTMLElement, action: string, text: string, check: () => Promise<void>): HTMLButtonElement {
    ctx.checkingSave();
    const retry = el("button", { type: "button", class: "btn btn-secondary check-save" }, "Retry");
    const message = el("span", {}, text);
    target.replaceChildren(icon("alert", "sm"), message, retry);
    let checking = false;
    function failed() {
      checking = false;
      retry.removeAttribute("aria-disabled");
      message.textContent = `Couldn’t refresh the register. We still couldn’t confirm ${action}.`;
    }
    retry.addEventListener("click", () => {
      if (checking) return;
      checking = true;
      retry.setAttribute("aria-disabled", "true");
      reportFailure(check(), failed);
    });
    return retry;
  }

  async function refreshForRetry(retry: HTMLButtonElement): Promise<boolean> {
    if (!retry.isConnected) return false;
    const refreshed = await new Promise<boolean>(resolve => ctx.refresh(undefined, resolve));
    if (!refreshed) throw new Error("Couldn’t refresh the register.");
    return retry.isConnected;
  }

  const changeWarning = el("div", { class: "note", role: "alert" });
  function showChangeWarning(action: string): void {
    if (!root.isConnected) return;
    const button = offerRetry(changeWarning, action, `We couldn’t confirm ${action}. Retry to check the register.`, async () => {
      if (!await refreshForRetry(button)) return;
      changeWarning.remove();
      heading.tabIndex = -1;
      heading.focus();
    });
    note.before(changeWarning);
    button.focus();
  }

  // A recovery belongs to one form. Its draft remains separate from the server rows
  // through both a failed read and inspection of a successful read.
  type DraftSave = ReturnType<typeof draftSave>;
  function draftSave(form: HTMLElement) {
    type Phase = "editing" | "unconfirmed" | "inspecting";
    type State = { kind: Phase } | { kind: "saving"; resume: Phase };
    let state: State = { kind: "editing" };

    // Retry may finish while a later submission is still queued.
    function transition(phase: Phase): void {
      if (state.kind === "saving") state.resume = phase;
      else state = { kind: phase };
    }

    const notice = el("div", { class: "note", role: "alert" });

    function reset(): void {
      transition("editing");
      notice.remove();
    }

    return {
      notice,
      reset,
      get inspecting() { return state.kind === "inspecting"; },
      get saving() { return state.kind === "saving"; },
      get recovering() { return (state.kind === "saving" ? state.resume : state.kind) !== "editing"; },
      async submit(work: () => Promise<void>): Promise<void> {
        if (state.kind === "saving") return;
        state = { kind: "saving", resume: state.kind };
        form.setAttribute("aria-busy", "true");
        try {
          await write(work);
        } finally {
          // Validation or a declined confirmation leaves any earlier warning intact.
          state = { kind: state.resume };
          form.removeAttribute("aria-busy");
        }
      },
      unconfirmed() { transition("unconfirmed"); },
      inspect() { transition("inspecting"); },
      dismiss() {
        if (state.kind === "saving") return;
        if (state.kind === "unconfirmed") showChangeWarning("the save");
        reset();
      },
    };
  }

  function unconfirmed(error: unknown, save: DraftSave, day: string, original?: RegisterTransaction | null, inspect?: (message: HTMLElement) => void): boolean {
    if (!uncertain(error)) return false;
    save.unconfirmed();
    const target = save.notice;
    const retry = offerRetry(target, "the save", "Connection lost. We couldn’t confirm the save. Retry to check the register before saving again.", async () => {
      const message = el("span", {}, "Register refreshed. Check for your transaction before saving again.");
      let otherRows: RegisterTransaction[] = [];
      // A different month or the Reconcile filter could hide a committed transaction.
      const month = day.slice(0, 7);
      if (month < ctx.range.first || month > ctx.range.last) {
        message.append(" The submitted date is outside the register’s month range.");
      } else if (month !== ctx.month || !reconcile.hidden) {
        otherRows = (await client.accountMonth(account.id, month)).transactions;
        const items = otherRows.filter(row => row.date === day);
        message.append(` ${shortDate(day)}: `);
        if (!items.length) message.append("No transactions");
        for (const [index, row] of items.entries()) {
          if (index) message.append("; ");
          if (row.payee) message.append(row.payee, " · ");
          if (row.memo) message.append(row.memo, " · ");
          message.append(el("span", { class: "money" }, formatMoney(row.amount, { symbol: true })));
        }
        message.append(".");
      }
      if (!await refreshForRetry(retry)) return;
      if (!inspect) save.inspect();
      if (original) {
        const current = otherRows.find(row => row.id === original.id) ?? monthRows.find(row => row.id === original.id);
        if (current) Object.assign(original, current);
      }
      if (retry === document.activeElement && !inspect) (original && editing ? editing.draft : entryDraft).payee.focus();
      target.replaceChildren();
      if (inspect) inspect(message);
      else target.append(icon("alert", "sm"), message);
    });
    if (!inspect) {
      note.before(target);
      retry.focus();
    }
    return true;
  }

  function showError(draft: Draft, error: unknown): void {
    if (error instanceof SplitError) {
      draft.splits.showNote(error);
      (error.target ?? draft.amount).focus();
      return;
    }
    const field = error instanceof DraftError ? error.field : fieldOf(error);
    draft.mark(field);
    setNote(note, messageOf(error));
  }

  // Undo and form writes share one queue so an older response cannot replace a newer balance.
  let pending = Promise.resolve();
  function write(work: () => Promise<void>): Promise<void> {
    const result = pending.then(work);
    pending = result.catch(() => undefined);
    return result;
  }

  function snack(message: string, undo: () => Promise<void | false>): void {
    ctx.snack(message, () => write(async () => {
      try {
        if (await undo() === false) snack(message, undo);
      } catch (error) {
        if (!uncertainChange(error, "Undo")) throw error;
      }
    }));
  }

  // Desktop forms share a submission guard, but never a draft or a Retry.
  const desktopSaving = () => entrySave.saving || editing?.save.saving;

  async function add(values: NewTransactionInput): Promise<Transaction> {
    const added = await client.addTransaction(account.id, values, ctx.month);
    highlight(added.id);
    ctx.refresh(added.snapshot);
    return added;
  }

  async function undoAdd({ id, updatedAt }: Transaction): Promise<void | false> {
    if (!await confirmedChange(id, undefined, updatedAt)) return false;
    const snapshot = await client.deleteTransaction(id, ctx.month);
    showDeletion(id, snapshot);
  }

  // A tick in another tab may have changed either side since the editor opened.
  async function confirmedChange(id: string, changes?: TransactionEditInput, confirmedAt?: string) {
    const transaction = await client.openTransaction(id);
    const { category } = transaction;
    let partner;
    if (category.kind === "transfer") {
      const { transactions: rows } = await client.listTransactions(category.accountId);
      partner = rows.find(row => row.category.kind === "transfer" && row.category.transferId === category.transferId);
      if (!partner) throw new Error("The transfer changed. Reload and try again.");
    }
    const changesBoth = !changes || changes.amount !== undefined || changes.date !== undefined;
    const removesPartner = partner && changes?.category && !sameCategory(category, changes.category);
    const affected = (changesBoth && transaction.cleared) || ((changesBoth || removesPartner) && partner?.cleared);
    const alreadyConfirmed = confirmedAt === transaction.updatedAt && (!partner || partner.updatedAt === confirmedAt);
    if (affected && !alreadyConfirmed && !window.confirm("This is cleared. Changing it changes your Cleared balance.")) return;
    return { transaction, partner };
  }

  function showDeletion(id: string, snapshot: RegisterSnapshot | undefined): void {
    transactions = transactions.filter(row => row.id !== id);
    if (!ctx.refresh(snapshot)) paint();
  }

  async function deleteWithUndo(row: RegisterTransaction): Promise<(() => Promise<void>) | undefined> {
    const current = await confirmedChange(row.id);
    if (!current) return;
    const { transaction, partner } = current;
    const snapshot = await client.deleteTransaction(transaction.id, ctx.month);
    if (editing?.id === transaction.id) {
      editing.save.reset();
      editing = null;
    }
    showDeletion(transaction.id, snapshot);
    return async () => {
      const back = await client.addTransaction(transaction.accountId, { ...fieldsOf(transaction), ...restoreFields(partner) }, ctx.month);
      highlight(back.id);
      ctx.refresh(back.snapshot);
    };
  }

  function restoreFields(partner?: Transaction) {
    if (!partner) return {};
    const { cleared, payee, memo } = partner;
    return { restorePartner: { cleared, payee, memo } };
  }

  async function saveChanges(id: string, changes: TransactionEditInput, previous: TransactionEditInput) {
    const needsCheck = changes.amount !== undefined || changes.date !== undefined || changes.category !== undefined;
    const current = needsCheck ? await confirmedChange(id, changes) : { partner: undefined };
    if (!current) return;
    const partner = previous.category?.kind === "transfer" ? current.partner : undefined;
    const saved = await client.editTransaction(id, changes, ctx.month);
    const undo = async (): Promise<void | false> => {
      if (needsCheck && !await confirmedChange(id, previous, saved.updatedAt)) return false;
      showEdit(await client.editTransaction(id, { ...previous, ...restoreFields(partner) }, ctx.month));
    };
    return { saved, undo };
  }

  function showEdit({ snapshot, ...saved }: SavedTransaction): void {
    highlight(saved.id);
    // A month snapshot cannot replace the cross-month list. Apply the confirmed edit before the next read.
    const visible = reconcile.hidden ? saved.date.startsWith(ctx.month) : !saved.cleared && saved.date <= date.value;
    transactions = visible
      ? transactions.map(row => row.id === saved.id ? { ...row, ...saved } : row)
      : transactions.filter(row => row.id !== saved.id);
    if (!ctx.refresh(snapshot)) paint();
  }

  async function saveEntry(): Promise<void> {
    if (desktopSaving()) return;
    entryDraft.clearMarks();
    setNote(note, null);
    let values;
    try {
      values = entryDraft.read();
    } catch (error) {
      showError(entryDraft, error);
      return;
    }
    await entrySave.submit(async () => {
      try {
        const { date, ...rest } = values;
        const added = await add(date ? values : rest);
        entrySave.reset();
        entryDraft.load(null, true);
        entryDraft.payee.focus();
        snack(`Added ${describe(added)}.`, () => undoAdd(added));
      } catch (error) {
        if (!unconfirmed(error, entrySave, values.date || ctx.today)) showError(entryDraft, error);
      }
    });
  }

  function onKeys(form: HTMLElement, save: () => void, cancel: () => void): void {
    form.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        save();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
  }
  onKeys(entry, () => reportFailure(saveEntry(), note), () => {
    if (entrySave.saving) return;
    entryDraft.load(null);
    entrySave.dismiss();
    setNote(note, null);
  });

  // Editing in place: one row at a time becomes a form with Delete, Cancel and Save.
  function startEdit(transaction: RegisterTransaction): void {
    if (desktopSaving() || editing?.save.recovering) return;
    if (editing) stopEdit(false);
    const editor = rowEditor("edit");
    const del = el("button", { class: "btn btn-quiet sm del", type: "button" }, icon("trash", "sm"), "Delete");
    const cancel = el("button", { class: "btn btn-quiet sm", type: "button" }, "Cancel");
    const save = el("button", { class: "btn btn-primary sm", type: "button" }, "Save");
    editor.footer.append(el("div", { class: "eacts" }, del, cancel, save));
    editor.draft.load(transaction);
    editor.node.dataset.id = transaction.id;
    const submission = draftSave(editor.node);
    editing = { id: transaction.id, node: editor.node, draft: editor.draft, save: submission };
    const doSave = () => reportFailure(saveEdit(transaction, editor.draft, submission), note);
    save.addEventListener("click", doSave);
    cancel.addEventListener("click", () => stopEdit(true));
    del.addEventListener("click", () => reportFailure(remove(transaction, submission), note));
    onKeys(editor.node, doSave, () => stopEdit(true));
    paint();
    editor.draft.payee.focus();
  }

  function stopEdit(focusRow: boolean): void {
    if (desktopSaving()) return;
    editing?.save.dismiss();
    const id = editing?.id;
    editing = null;
    setNote(note, null);
    paint();
    if (focusRow && id) body.querySelector<HTMLElement>(`.rrow[data-id="${CSS.escape(id)}"]`)?.focus();
  }

  async function saveEdit(transaction: RegisterTransaction, draft: Draft, save: DraftSave): Promise<void> {
    if (desktopSaving()) return;
    draft.clearMarks();
    setNote(note, null);
    let values;
    try {
      values = draft.read();
    } catch (error) {
      showError(draft, error);
      return;
    }
    const { changes, previous } = diff(transaction, values);
    if (Object.keys(changes).length === 0) {
      stopEdit(true);
      return;
    }
    await save.submit(async () => {
      try {
        const result = await saveChanges(transaction.id, changes, previous);
        if (!result) return;
        const { saved, undo } = result;
        save.reset();
        if (editing?.save === save) editing = null;
        showEdit(saved);
        body.querySelector<HTMLElement>(`.rrow[data-id="${CSS.escape(saved.id)}"]`)?.focus();
        snack(`Saved ${describe(saved)}.`, undo);
      } catch (error) {
        if (editing?.save !== save || !unconfirmed(error, save, values.date, transaction)) showError(draft, error);
      }
    });
  }

  async function remove(transaction: RegisterTransaction, save: DraftSave): Promise<void> {
    if (desktopSaving()) return;
    setNote(note, null);
    await save.submit(async () => {
      try {
        const undo = await deleteWithUndo(transaction);
        if (!undo) return;
        entryDraft.payee.focus();
        snack(`Deleted ${describe(transaction)}.`, undo);
      } catch (error) {
        if (!uncertainChange(error, "the deletion")) setNote(note, messageOf(error));
      }
    });
  }

  // Phone: one bottom sheet adds ("Save and add another" keeps the date) or edits a transaction.
  function openPhoneSheet(transaction: RegisterTransaction | null): void {
    const titleId = uid("tx-title");
    let signSeg!: ReturnType<typeof segmented<"out" | "in">>;
    const prefix = el("span", { class: "sign", "aria-hidden": "true" }, `${MINUS}$`);
    const draft = createDraft({
      ...draftData, payees: () => payees, payeeList: payeeListId, defaultDate, inputClass: "input", inline: true,
      onSign: (next) => {
        signSeg?.set(next > 0 ? "in" : "out");
        prefix.textContent = `${next > 0 ? "+" : MINUS}$`;
        prefix.classList.toggle("in", next > 0);
      },
    });
    signSeg = segmented("Out or in", [["out", "Out"], ["in", "In"]] as const, "out", { onChange: (value) => draft.setSign(value === "in" ? 1 : -1) });
    draft.amount.id = uid("sx-amt");
    draft.amount.removeAttribute("aria-label");
    const labelled = (text: string, control: HTMLElement, target: HTMLInputElement) => {
      target.id ||= uid("sx");
      target.removeAttribute("aria-label");
      return el("div", { class: "field" }, el("label", { for: target.id }, text), control);
    };
    const status = el("div", { class: "sstat", role: "status" });
    const accountStatus = () => status.replaceChildren(icon("bank", "sm"), el("span", {}, account.name));
    accountStatus();
    const setStatus = (kind: "ok" | "err", message: string, undo?: () => Promise<void>) => {
      status.className = `sstat ${kind}`;
      status.replaceChildren(icon(kind === "ok" ? "check" : "alert", "sm"), el("span", {}, message));
      if (kind === "err" && dialog.classList.contains("short")) status.scrollIntoView({ block: "nearest" });
      if (undo) {
        const button = el("button", { class: "btn btn-quiet sm", type: "button" }, "Undo");
        button.addEventListener("click", () => run(undo, "undo"));
        status.append(button);
      }
    };
    let lastSaved = "";

    const primary = el("button", { class: "btn btn-primary wide", type: "submit" }, transaction ? "Save" : "Save and add another");
    const secondary = el("button", { class: "btn btn-quiet", type: "button" },
      ...(transaction ? [icon("trash", "sm"), "Delete"] : ["Save and close"]));
    const closeButton = el("button", { class: "icon-btn", type: "button", "aria-label": "Close" }, icon("x", "sm"));
    const amountField = el("div", { class: "field" }, el("label", { for: draft.amount.id }, "Amount"), el("div", { class: "amount big" }, prefix, draft.amount));
    const form = el("form", { class: "sheet-form", novalidate: true },
      el("span", { class: "grab", "aria-hidden": "true" }),
      el("div", { class: "sheet-head" }, el("h2", { id: titleId }, transaction ? "Edit transaction" : "New transaction"), closeButton),
      status,
      el("div", { class: "sheet-body" },
        el("div", { class: "amt-row" }, amountField, signSeg.root),
        labelled("Payee", draft.payee, draft.payee),
        labelled("Category", draft.picker.root, draft.picker.input),
        draft.preview,
        draft.splits.root,
        el("div", { class: "two" }, labelled("Date", draft.date, draft.date), labelled("Cleared", draft.cleared, draft.cleared)),
        labelled("Memo", draft.memo, draft.memo)),
      el("div", { class: "sheet-footer" }, primary, el("div", { class: "frow2" }, secondary)));
    const dialog = el("dialog", { class: "sheet tx-sheet", "aria-labelledby": titleId }, form);
    draft.load(transaction);

    const sheetSave = draftSave(form);
    let submittedDay = ctx.today;
    type Operation = "undo" | "delete";
    function run(work: () => Promise<void>, action?: Operation): void {
      reportFailure(attempt(work, action), (message) => setStatus("err", message));
    }

    function inspect(message: HTMLElement): void {
      if (!dialog.open || !root.isConnected) return;
      sheetSave.inspect();
      const resume = el("button", { type: "button", class: "btn btn-secondary" }, "Resume draft");
      const notice = el("div", { class: "note inspect", role: "status" }, message, resume);
      resume.addEventListener("click", () => {
        notice.remove();
        sheetSave.reset();
        showSheet(dialog);
        draft.amount.focus();
      });
      dialog.close();
      tableNode.before(notice);
      dialog.addEventListener("close", () => resume.focus(), { once: true });
    }

    async function attempt(work: () => Promise<void>, action?: Operation): Promise<void> {
      if (sheetSave.saving) return;
      closeButton.disabled = primary.disabled = secondary.disabled = true;
      try {
        await sheetSave.submit(work);
      } catch (error) {
        if (error instanceof SplitError) {
          draft.splits.showNote(error);
          (error.target ?? draft.amount).focus();
          draft.splits.root.querySelector(".snote")?.scrollIntoView({ block: "nearest" });
          return;
        }
        if (action && uncertainChange(error, action === "undo" ? "Undo" : "the deletion")) {
          if (action === "undo") {
            status.className = "sstat";
            accountStatus();
            inspect(el("span", {}, "Check the register before continuing with your next transaction."));
          } else dialog.close();
          return;
        }
        if (unconfirmed(error, sheetSave, submittedDay, transaction, inspect)) {
          status.className = "sstat";
          accountStatus();
          status.before(sheetSave.notice);
          sheetSave.notice.scrollIntoView({ block: "nearest" });
          return;
        }
        draft.mark(error instanceof DraftError ? error.field : fieldOf(error));
        setStatus("err", messageOf(error));
      } finally {
        closeButton.disabled = primary.disabled = secondary.disabled = false;
      }
    }

    async function saveNew(close: boolean): Promise<void> {
      draft.clearMarks();
      const values = draft.read();
      submittedDay = values.date || ctx.today;
      const added = await add({ ...values, date: submittedDay });
      sheetSave.reset();
      lastSaved = describe(added);
      if (close) {
        dialog.close();
        snack(`Added ${lastSaved}.`, () => undoAdd(added));
        return;
      }
      // Ready for the next one: the date, account and cleared state stay.
      draft.load(null, true);
      draft.date.value = values.date;
      draft.cleared.checked = values.cleared;
      setStatus("ok", `Added ${lastSaved}.`, async () => {
        if (await undoAdd(added) === false) return;
        setStatus("ok", `Undid ${lastSaved}.`);
        draft.amount.focus();
      });
      draft.amount.focus();
    }

    async function saveExisting(existing: RegisterTransaction): Promise<void> {
      draft.clearMarks();
      const values = draft.read();
      submittedDay = values.date;
      const { changes, previous } = diff(existing, values);
      if (Object.keys(changes).length) {
        const result = await saveChanges(existing.id, changes, previous);
        if (!result) return;
        const { saved, undo } = result;
        sheetSave.reset();
        showEdit(saved);
        snack(`Saved ${describe(saved)}.`, undo);
      }
      dialog.close();
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      run(() => transaction ? saveExisting(transaction) : saveNew(false));
    });
    secondary.addEventListener("click", () => run(async () => {
      if (!transaction) return saveNew(true);
      const undo = await deleteWithUndo(transaction);
      if (!undo) return;
      dialog.close();
      snack(`Deleted ${describe(transaction)}.`, undo);
    }, transaction ? "delete" : undefined));
    form.addEventListener("input", () => {
      draft.clearMarks();
      if (status.classList.contains("err")) {
        status.className = "sstat";
        accountStatus();
      }
    });
    closeButton.addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => { if (sheetSave.saving) event.preventDefault(); });
    returnFocusOnClose(dialog, () =>
      (transaction && body.querySelector<HTMLElement>(`.rrow[data-id="${CSS.escape(transaction.id)}"]`)) ?? addButton);
    dialog.addEventListener("close", () => {
      if (!sheetSave.inspecting) sheetSave.dismiss();
      const retry = changeWarning.querySelector<HTMLButtonElement>("button");
      retry?.focus();
      retry?.scrollIntoView({ block: "center" });
    });
    showSheet(dialog);
    draft.amount.focus();
  }

  // Writes are queued, but a previous save can repaint any row while its tick is pending.
  const pendingTicks = new Map<string, boolean>();
  function renderRow(transaction: RegisterTransaction): HTMLElement {
    const { category } = transaction;
    const name = category.kind === "transfer" ? transferLabel(category.accountId, transaction.amount, accounts) : categoryLabel(category, table);
    const sub = el("span", { class: "sub" }, el("span", { class: "st" }, `${name} · ${shortDate(transaction.date)}`));
    const tick = el("input", { type: "checkbox", class: "clear-tick", "aria-label": "Cleared", checked: pendingTicks.get(transaction.id) ?? transaction.cleared });
    if (pendingTicks.has(transaction.id)) tick.setAttribute("aria-disabled", "true");
    tick.addEventListener("click", (event) => {
      event.stopPropagation();
      if (tick.hasAttribute("aria-disabled")) event.preventDefault();
    });
    tick.addEventListener("change", () => {
      const cleared = tick.checked;
      const offerUndo = !reconcile.hidden && cleared;
      pendingTicks.set(transaction.id, cleared);
      tick.setAttribute("aria-disabled", "true");
      setNote(note, null);
      reportFailure(write(async () => {
        const saved = await client.editTransaction(transaction.id, { cleared }, ctx.month);
        pendingTicks.delete(transaction.id);
        showEdit(saved);
        if (offerUndo) snack(`Cleared ${describe(transaction)}.`, async () => {
          showEdit(await client.editTransaction(transaction.id, { cleared: false }, ctx.month));
        });
      }).catch(error => {
        pendingTicks.delete(transaction.id);
        paint();
        if (!uncertainChange(error, "the Cleared change")) throw error;
      }), note);
    });
    const row = el("div", { role: "row", class: `rrow${transaction.id === highlightId ? " just-saved" : ""}`, tabindex: "0", "data-id": transaction.id },
      el("div", { role: "cell", class: "c cleared" }, tick),
      el("div", { role: "cell", class: "c date num" }, shortDate(transaction.date)),
      el("div", { role: "cell", class: "c payee" }, el("span", { class: "pn" }, transaction.payee), sub),
      el("div", { role: "cell", class: "c cat" }, categoryDot(transaction.category, table), el("span", { class: "cn" }, name)),
      el("div", { role: "cell", class: "c memo" }, el("span", {}, transaction.memo)),
      el("div", { role: "cell", class: `c amt num${transaction.amount > 0 ? " in" : ""}` }, formatMoney(transaction.amount)),
      el("div", { role: "cell", class: "c bal num" }, formatMoney(transaction.runningBalance)));
    const open = () => {
      if (account.closed) return;
      const current = transactions.find((item) => item.id === transaction.id);
      if (!current) return;
      if (phone.matches) openPhoneSheet(current);
      else startEdit(current);
    };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.target !== row || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      open();
    });
    return row;
  }

  /** The register's rows; an edit whose transaction is gone closes. */
  function rows(): HTMLElement[] {
    // Keep an uncertain edit above the actual server rows, even if the date moved out of this month.
    if (editing?.save.recovering) return [editing.node, ...transactions.map(renderRow)];
    if (editing && !transactions.some((transaction) => transaction.id === editing!.id)) {
      // A Cleared tick ahead of this edit in the queue can remove its row from Reconcile.
      if (editing.save.saving) return [editing.node, ...transactions.map(renderRow)];
      editing = null;
    }
    return transactions.map((transaction) => transaction.id === editing?.id ? editing.node : renderRow(transaction));
  }

  function paint(next = rows()): void {
    // The follow-up read usually confirms the write without changing any visible rows.
    if (next.length === body.childElementCount && next.every((row, index) => row.isEqualNode(body.children.item(index)))) return;
    const focused = document.activeElement;
    const row = focused?.closest<HTMLElement>(".rrow");
    const tick = focused?.matches(".clear-tick");
    const index = row && row.parentNode === body ? Array.from(body.children).indexOf(row) : -1;
    replaceRows(next);
    if (index < 0 || !row || focused?.isConnected) return;
    const same = next.find(item => item.dataset.id === row.dataset.id);
    if (tick) {
      const target = same ?? next[Math.min(index, next.length - 1)];
      (target?.querySelector<HTMLElement>(".clear-tick") ?? (reconcile.hidden ? start : done)).focus();
    } else if (focused === row) same?.focus({ preventScroll: true });
  }

  function replaceRows(next: HTMLElement[]): void {
    const editor = editing?.node;
    if (!editor || editor.parentNode !== body) {
      body.replaceChildren(...next);
      return;
    }
    // Keep the live editor attached during a retry so focus, selection and the draft survive.
    const index = next.indexOf(editor);
    while (editor.previousSibling) editor.previousSibling.remove();
    while (editor.nextSibling) editor.nextSibling.remove();
    editor.before(...next.slice(0, index));
    editor.after(...next.slice(index + 1));
  }

  return {
    root,
    /**
     * Draws `data`, all or nothing: if building the page throws, the page keeps showing what it showed, and the
     * data the rest of the page reads stays the data it shows.
     */
    checkReconcile,
    render(data: RegisterData, checking = false): void {
      const shown = { account, table, accounts, payees, transactions, editing };
      let built: { rows: HTMLElement[]; options: HTMLElement[]; closing: string; cleared: string; ends: HTMLElement[] };
      try {
        account = data.account;
        table = data.table;
        accounts = data.accounts;
        payees = data.payees;
        if (reconcile.hidden) transactions = data.register.transactions;
        // The register ends with the balance the month began with.
        const oldest = data.register.transactions.at(-1);
        const opening = oldest ? oldest.runningBalance - oldest.amount : data.register.balance;
        built = {
          rows: rows(),
          options: payees.map((entry) => el("option", { value: entry.payee })),
          closing: formatMoney(data.register.balance, { symbol: true }),
          cleared: formatMoney(account.clearedBalance, { symbol: true }),
          ends: [el("span", {}, `Balance before ${shortDate(`${ctx.month}-01`)}`), el("span", {}, formatMoney(opening))],
        };
      } catch (error) {
        ({ account, table, accounts, payees, transactions, editing } = shown);
        throw error;
      }
      // A complete read supersedes warnings about changes already visible in this register.
      if (!checking) changeWarning.remove();
      monthRows = data.register.transactions;
      if (!reconcile.hidden) {
        updateDifference();
        if (!checking) loadReconcile();
      }
      heading.textContent = account.name;
      // A closed account takes no new transactions.
      entry.hidden = addbar.hidden = account.closed;
      tableNode.setAttribute("aria-label", `${account.name} register`);
      balance.textContent = built.closing;
      cleared.textContent = built.cleared;
      uncleared.textContent = String(account.unclearedCount);
      payeeList.replaceChildren(...built.options);
      paint(built.rows);
      end.replaceChildren(...built.ends);
    },
    refreshWarning(state: "retrying" | "failed" | "clear"): void {
      const warning = "Your change was saved, but the register could not refresh.";
      if (note.lastChild && note.lastChild !== refreshNotice) return;
      if (state === "retrying") {
        setNote(note, warning + " Retrying automatically.");
        refreshNotice = note.lastChild;
      } else if (refreshNotice?.parentNode === note) {
        setNote(note, state === "failed" ? warning + " Reload to refresh." : null);
        refreshNotice = note.lastChild;
      }
    },
  };
}
