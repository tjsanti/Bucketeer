// What each page of the UI shows, read together: the page's HTML carries it, and one request reads it again.
import type { Bucketeer } from "./core/index.js";

/** The URLs that are pages: /, /settings, /budgets/<id>/buckets, /budgets/<id>/accounts and /budgets/<id>/accounts/<accountId>. */
export const pagePath = /^\/(?:(settings)|budgets\/([^/]+)\/(?:(buckets)|accounts(?:\/([^/]+))?))?\/?$/;

/** `month` is the URL's; one outside the budget's range reads the current month. `/` opens `lastBudget`, or the first. */
export function readPage(core: Bucketeer, path: RegExpExecArray, month: string | null, lastBudget: string | undefined) {
  const [, settings, budgetId, buckets, accountId] = path;
  const budgets = core.listBudgets();
  if (settings) return { kind: "settings" as const, budgets, backups: core.listBackups(), settings: core.backupSettings() };

  const section = budgetId && !buckets ? "accounts" as const : "buckets" as const;
  const budget = budgets.find(({ id }) => id === (budgetId ?? lastBudget)) ?? (budgetId ? undefined : budgets[0]);
  if (!budget) return { kind: "missing" as const, budgets, section };
  const accounts = core.listAccounts(budget.id);
  const account = accounts.find(({ id }) => id === accountId);
  if (accountId && !account) return { kind: "missing" as const, budgets, section, budget, accounts };

  // With the range, the server's today: clients default new dates to it, never their own clock (ADR-0007).
  const range = { ...core.monthRange(budget.id), today: core.today() };
  const chosen = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month >= range.first && month <= range.last ? month : range.current;
  const shared = { budgets, section, budget, accounts, range, month: chosen, table: core.listBucketTable(budget.id) };
  if (account) return { kind: "register" as const, ...shared, account, register: core.accountMonth(account.id, chosen), payees: core.payees(budget.id) };
  const recent = core.listBudgetTransactions(budget.id, { limit: 6 });
  if (section === "buckets") return { kind: section, ...shared, recent, view: core.bucketMonth(budget.id, chosen) };
  return { kind: section, ...shared, recent, balances: core.accountBalances(budget.id, chosen) };
}

export type Page = ReturnType<typeof readPage>;
