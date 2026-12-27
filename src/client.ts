import type { Page } from "./page.js";
import type { StartupAction } from "./core/startup-actions.js";
import type { Backup, BackupList, BackupPreview } from "./core/backups.js";
import type { BackupSettings } from "./core/backup-settings.js";
import type {
  TransactionPreview, DeletedTransaction, SavedTransaction, Account, AccountMonth, MonthRange, Rain, RainPlan, AccountEditInput, ArchiveResult, AssignInput, Bucket, BucketMonth, BucketMonthView, BucketEditInput, BucketGroup, BucketRevertInput, BucketMoveInput, BucketTable, Budget, BudgetNameInput,
  GroupNameInput, GroupRenameInput, Health, MoveInput, NewAccountInput, NewBucketInput, NewTransactionInput, PayeeHistory, RegisterTransaction, Transaction, TransactionEditInput,
} from "./core/index.js";

export class ApiError extends Error {
  constructor(public readonly code: string, message: string, public readonly field?: string) {
    super(message);
    this.name = "ApiError";
  }
}

export type Refreshed<K extends Page["kind"]> = Extract<Page, { kind: K }> | null;
type Client = ReturnType<typeof createClient>;
export type BucketUpdates = ReturnType<Client["bucketUpdates"]>;
export type AccountUpdates = ReturnType<Client["accountUpdates"]>;

type RestorePartner = { restorePartner?: Pick<Transaction, "cleared" | "payee" | "memo"> };

export function createClient(baseUrl: string, onReload?: (restored: boolean) => void, onDisconnect?: (health: boolean) => void, marker: string | null = null) {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("Server URL must use HTTP or HTTPS.");

  // A restore in this tab replaced the data an earlier request describes, so neither its answer nor an Undo made from it applies now.
  function checkRestored(sent: string | null, restoring: boolean) {
    if (!restoring && sent && sent !== marker) throw new ApiError("restore_conflict", "Bucketeer was restored from a backup before this finished.");
  }

  // Budget pages already read, to show at once while they are read again. Any write starts an empty map when it is sent
  // and again when it is answered, so a read that overlaps one is kept only in a map nothing uses.
  let pages = new Map<string, { at: number; order: number; page?: Page }>();
  let reads = 0;
  // Writes that went through, or may have.
  let written = 0;
  // Settles with every write now on its way.
  let writing: Promise<unknown> | undefined;
  const kept = (path: string) => {
    const entry = pages.get(path);
    return entry && Date.now() - entry.at < 600_000 ? entry : undefined;
  };
  /** `unwanted` tells whether whoever asked has moved on, so a failure is nobody's news. */
  async function readPage(path: string, unwanted?: () => boolean, init?: RequestInit): Promise<Page> {
    const into = pages, order = ++reads;
    const page = await request<Page>(`/api/page${path}`, init, false, unwanted);
    // What "/" shows depends on the last budget used, and Settings on more than writes from here.
    // Answers can arrive out of order; the read asked for last is the newest.
    if (path.startsWith("/budgets/") && order > (into.get(path)?.order ?? 0)) into.set(path, { at: Date.now(), order, page });
    return page;
  }

  async function request<T>(path: string, init?: RequestInit, restoring = false, unwanted?: () => boolean): Promise<T> {
    function unreachable(): never {
      if (!unwanted?.()) onDisconnect?.(path === "/health");
      throw new ApiError("unreachable", "Cannot reach the Bucketeer server. Check its address and whether it is running.");
    }
    const sent = marker;
    const writes = init?.method && !path.endsWith("/preview");
    let settle = () => {};
    if (writes) {
      pages = new Map();
      const all = writing = Promise.all([writing, new Promise<void>(resolve => { settle = resolve; })])
        .then(() => { if (writing === all) writing = undefined; });
    }
    let response: Response | undefined;
    try {
      const headers = new Headers(init?.headers);
      if (marker && init?.method) headers.set("x-bucketeer-restore", marker);
      response = await fetch(new URL(path, base), { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(5_000) });
    } catch {
      unreachable();
    } finally {
      if (writes) {
        pages = new Map();
        if (!response || response.ok) written++;
        settle();
      }
    }
    checkRestored(sent, restoring);
    const received = response.headers.get("x-bucketeer-restore");
    const changed = received && marker && received !== marker && !(restoring && response.ok);
    if (changed) onReload?.(received.startsWith("restore-") && marker !== "upgrade_waiting");
    if (!marker || (restoring && response.ok)) marker = received;
    if (response.status === 204) return undefined as T;
    if (response.status === 502 || response.status === 504) unreachable();
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (response.status === 503) unreachable();
      throw new ApiError("invalid_response", "Server returned an invalid JSON response.");
    }
    checkRestored(sent, restoring);
    if (!response.ok) {
      const error = (body as { error?: { code?: string; message?: string; field?: string } } | null)?.error;
      // A gateway can return JSON too. Keep Bucketeer's own structured startup errors.
      if (response.status === 503 && (typeof error?.code !== "string" || typeof error.message !== "string")) unreachable();
      if (error?.code === "restore_conflict" && !changed) onReload?.(false);
      throw new ApiError(error?.code ?? "request_failed", error?.message ?? `Request failed with HTTP ${response.status}.`, error?.field);
    }
    return body as T;
  }

  const send = (method: string, body?: unknown): RequestInit => body === undefined
    ? { method }
    : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const account = (id: string) => `/api/accounts/${encodeURIComponent(id)}`;
  const budgetPath = (id: string) => `/api/budgets/${encodeURIComponent(id)}`;
  const group = (id: string) => `/api/groups/${encodeURIComponent(id)}`;
  const bucket = (id: string) => `/api/buckets/${encodeURIComponent(id)}`;
  function registerQuery(month?: string, version?: string, reconcileDate?: string) {
    const params = new URLSearchParams();
    if (month !== undefined) params.set("registerMonth", month);
    if (version !== undefined) params.set("version", version);
    if (reconcileDate !== undefined) params.set("reconcileDate", reconcileDate);
    return params.size ? `?${params}` : "";
  }
  const transaction = (id: string) => `/api/transactions/${encodeURIComponent(id)}`;

  let saves = 0;
  function updates<P = undefined>(path?: string) {
    async function write<T>(url: string, init: RequestInit, restoring = false) {
      const headers = new Headers(init.headers);
      if (path) headers.set("x-bucketeer-page", path);
      type Result = [P] extends [undefined] ? T : (T extends void ? object : T) & { page: P };
      const before = saves, sent = marker;
      const result = await request<Result>(url, { ...init, headers }, restoring);
      if (!path) return result;
      // Answers to overlapping saves can arrive out of order, so only a fresh read is sure to show them all.
      let page: unknown;
      for (let seen = before + 1, now = ++saves; now !== seen; now = saves) {
        seen = now;
        page = await request(`/api/page${path}`).catch(() => null);
        checkRestored(sent, restoring);
      }
      return page === undefined ? result : { ...result, page };
    }
    return {
      updateBackupSettings: (changes: Partial<BackupSettings>) => write<BackupSettings>("/api/backups/settings", send("PATCH", changes)),
      deleteBackup: (id: string) => write<void>(`/api/backups/${encodeURIComponent(id)}`, send("DELETE")),
      takeBackup: () => write<Backup>("/api/backups", { ...send("POST", {}), signal: AbortSignal.timeout(120_000) }),
      restoreBackup: (id: string) => write<Backup>(`/api/backups/${encodeURIComponent(id)}/restore`, {
        ...send("POST", {}), signal: AbortSignal.timeout(120_000),
      }, true),
      createAccount: (budgetId: string, input: NewAccountInput) => write<Account>(`/api/budgets/${encodeURIComponent(budgetId)}/accounts`, send("POST", input)),
      editAccount: (id: string, input: AccountEditInput) => write<Account>(account(id), send("PATCH", input)),
      closeAccount: (id: string) => write<Account>(`${account(id)}/close`, send("POST")),
      reopenAccount: (id: string) => write<Account>(`${account(id)}/reopen`, send("POST")),
      createGroup: (budgetId: string, input: GroupNameInput) => write<BucketGroup>(`${budgetPath(budgetId)}/groups`, send("POST", input)),
      renameGroup: (id: string, input: GroupRenameInput) => write<BucketGroup>(group(id), send("PATCH", input)),
      moveGroup: (id: string, input: MoveInput) => write<BucketGroup>(`${group(id)}/move`, send("POST", input)),
      deleteGroup: (id: string) => write<void>(group(id), send("DELETE")),
      createBucket: (budgetId: string, input: NewBucketInput) => write<Bucket>(`${budgetPath(budgetId)}/buckets`, send("POST", input)),
      editBucket: (id: string, input: BucketEditInput) => write<Bucket>(bucket(id), send("PATCH", input)),
      revertBucket: (id: string, input: BucketRevertInput) => write<Bucket>(`${bucket(id)}/revert`, send("POST", input)),
      moveBucket: (id: string, input: BucketMoveInput) => write<Bucket>(`${bucket(id)}/move`, send("POST", input)),
      archiveBucket: (id: string) => write<ArchiveResult>(`${bucket(id)}/archive`, send("POST")),
      restoreBucket: (id: string) => write<Bucket>(`${bucket(id)}/restore`, send("POST")),
      planRain: (budgetId: string, month: string) => request<RainPlan>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}/rain`),
      bucketMonth: (budgetId: string, month: string) => request<BucketMonthView>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}`),
      assign: (bucketId: string, input: AssignInput) => write<BucketMonth>(`${bucket(bucketId)}/assign`, send("POST", input)),
      /** With `expect`, the preview being confirmed, the server refuses with rain_changed if the plan differs now. */
      rain: (budgetId: string, month: string, expect?: RainPlan) =>
        write<Rain>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}/rain`, send("POST", expect === undefined ? undefined : { expect })),
      undoRain: (rainId: string) => write<void>(`/api/rains/${encodeURIComponent(rainId)}/undo`, send("POST")),
    };
  }

  return {
    ...updates(),
    bucketUpdates: (path: string) => updates<Refreshed<"buckets">>(path),
    accountUpdates: (path: string) => updates<Refreshed<"accounts">>(path),
    backupUpdates: updates<Refreshed<"settings">>("/settings"),
    recoveryBackups: () => request<BackupList>("/startup/backups"),
    recoveryPreview: (id: string) => request<BackupPreview>(`/startup/backups/${encodeURIComponent(id)}`),
    resume: (action: StartupAction, input = {}) =>
      request(`/startup/${action}`, { ...send("POST", input), signal: AbortSignal.timeout(120_000) }, true),
    backupSettings: () => request<BackupSettings>("/api/backups/settings"),
    previewBackup: (id: string) => request<BackupPreview>(`/api/backups/${encodeURIComponent(id)}`),
    listBackups: () => request<BackupList>("/api/backups"),
    status: () => request<Health | { status: "upgrade_waiting" | "recovery"; reason: string }>("/health"),
    /** Everything the UI's page at `path` shows. */
    page: (path: string, unwanted?: () => boolean) => readPage(path, unwanted),
    written: () => written,
    writing: () => writing,
    /** The page as last read here, unless a write was sent since. */
    keptPage: (path: string) => kept(path)?.page,
    keepPage: (path: string, page: Page) => { pages.set(path, { at: Date.now(), order: ++reads, page }); },
    forgetPage: (path: string) => { pages.delete(path); },
    /** Reads a page likely to be opened next. A failure is silent: opening the page reads it again. */
    readAhead(path: string) {
      if (kept(path)) return;
      const into = pages;
      into.set(path, { at: Date.now(), order: 0 });
      readPage(path, () => true, { headers: { purpose: "prefetch" } }).catch(() => { if (!into.get(path)?.page) into.delete(path); });
    },
    listBudgets: () => request<Budget[]>("/api/budgets"),
    openBudget: (id: string) => request<Budget>(`/api/budgets/${encodeURIComponent(id)}`),
    createBudget: (input: BudgetNameInput) => request<Budget>("/api/budgets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
    renameBudget: (id: string, input: BudgetNameInput) => request<Budget>(`/api/budgets/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
    listAccounts: (budgetId: string) => request<Account[]>(`/api/budgets/${encodeURIComponent(budgetId)}/accounts`),
    openAccount: (id: string) => request<Account>(account(id)),
    listBucketTable: (budgetId: string) => request<BucketTable>(`${budgetPath(budgetId)}/buckets`),
    openBucket: (id: string) => request<Bucket>(bucket(id)),
    payees: (budgetId: string) => request<PayeeHistory[]>(`${budgetPath(budgetId)}/payees`),
    readyToAssign: (budgetId: string) => request<{ readyToAssign: number }>(`${budgetPath(budgetId)}/ready-to-assign`),
    recentTransactions: (budgetId: string, limit: number) => request<Transaction[]>(`${budgetPath(budgetId)}/transactions?limit=${limit}`),
    reconcileTransactions: (accountId: string, date: string) =>
      request<{ transactions: RegisterTransaction[] }>(`${account(accountId)}/reconcile?date=${encodeURIComponent(date)}`),
    finishReconcile: (accountId: string, input: { date: string; bankBalance: number }) =>
      request<{ difference: number; account: Account }>(`${account(accountId)}/reconcile`, send("POST", input)),
    listTransactions: (accountId: string) => request<{ transactions: RegisterTransaction[] }>(`${account(accountId)}/transactions`),
    addTransaction: (accountId: string, input: NewTransactionInput & RestorePartner, month?: string) =>
      request<SavedTransaction>(`${account(accountId)}/transactions${registerQuery(month)}`, send("POST", input)),
    openTransaction: (id: string) => request<Transaction>(transaction(id)),
    previewTransaction: (id: string, input: TransactionEditInput | null) =>
      request<TransactionPreview>(transaction(id) + "/preview", send("POST", input)),
    editTransaction: (id: string, input: TransactionEditInput & RestorePartner, month?: string, version?: string, reconcileDate?: string) =>
      request<SavedTransaction>(transaction(id) + registerQuery(month, version, reconcileDate), send("PATCH", input)),
    deleteTransaction: (id: string, month?: string, version?: string) =>
      request<DeletedTransaction | undefined>(transaction(id) + registerQuery(month, version), send("DELETE")),
    undoDeletion: (deletionId: string, month?: string) =>
      request<SavedTransaction>(`/api/deletions/${encodeURIComponent(deletionId)}/undo` + registerQuery(month), send("POST")),
    /** The budget's month range and the server's today, "YYYY-MM-DD" (ADR-0007). */
    monthRange: (budgetId: string) => request<MonthRange & { today: string }>(`${budgetPath(budgetId)}/month-range`),
    accountBalances: (budgetId: string, month: string) =>
      request<Record<string, number>>(`${budgetPath(budgetId)}/account-balances?month=${encodeURIComponent(month)}`),
    accountMonth: (accountId: string, month: string) => request<AccountMonth>(`${account(accountId)}/months/${encodeURIComponent(month)}`),
  };
}
