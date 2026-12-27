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

type RestorePartner = { restorePartner?: Pick<Transaction, "cleared" | "payee" | "memo"> };

export function createClient(baseUrl: string, onReload?: (restored: boolean) => void, onDisconnect?: (health: boolean) => void, marker: string | null = null) {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("Server URL must use HTTP or HTTPS.");

  async function request<T>(path: string, init?: RequestInit, restoring = false): Promise<T> {
    function unreachable(): never {
      onDisconnect?.(path === "/health");
      throw new ApiError("unreachable", "Cannot reach the Bucketeer server. Check its address and whether it is running.");
    }
    let response: Response;
    try {
      const headers = new Headers(init?.headers);
      if (marker && init?.method) headers.set("x-bucketeer-restore", marker);
      response = await fetch(new URL(path, base), { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(5_000) });
    } catch {
      unreachable();
    }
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
  function registerQuery(month?: string, version?: string) {
    const params = new URLSearchParams();
    if (month !== undefined) params.set("registerMonth", month);
    if (version !== undefined) params.set("version", version);
    return params.size ? `?${params}` : "";
  }
  const transaction = (id: string) => `/api/transactions/${encodeURIComponent(id)}`;

  return {
    recoveryBackups: () => request<BackupList>("/startup/backups"),
    recoveryPreview: (id: string) => request<BackupPreview>(`/startup/backups/${encodeURIComponent(id)}`),
    resume: (action: StartupAction, input = {}) =>
      request(`/startup/${action}`, { ...send("POST", input), signal: AbortSignal.timeout(120_000) }, true),
    backupSettings: () => request<BackupSettings>("/api/backups/settings"),
    updateBackupSettings: (changes: Partial<BackupSettings>) => request<BackupSettings>("/api/backups/settings", send("PATCH", changes)),
    deleteBackup: (id: string) => request<void>(`/api/backups/${encodeURIComponent(id)}`, send("DELETE")),
    takeBackup: () => request<Backup>("/api/backups", { ...send("POST", {}), signal: AbortSignal.timeout(120_000) }),
    previewBackup: (id: string) => request<BackupPreview>(`/api/backups/${encodeURIComponent(id)}`),
    restoreBackup: (id: string) => request<Backup>(`/api/backups/${encodeURIComponent(id)}/restore`, {
      ...send("POST", {}), signal: AbortSignal.timeout(120_000),
    }, true),
    listBackups: () => request<BackupList>("/api/backups"),
    status: () => request<Health | { status: "upgrade_waiting" | "recovery"; reason: string }>("/health"),
    /** Everything the UI's page at `path` shows. */
    page: (path: string) => request<Page>(`/api/page${path}`),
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
    createAccount: (budgetId: string, input: NewAccountInput) => request<Account>(`/api/budgets/${encodeURIComponent(budgetId)}/accounts`, send("POST", input)),
    openAccount: (id: string) => request<Account>(account(id)),
    editAccount: (id: string, input: AccountEditInput) => request<Account>(account(id), send("PATCH", input)),
    closeAccount: (id: string) => request<Account>(`${account(id)}/close`, send("POST")),
    reopenAccount: (id: string) => request<Account>(`${account(id)}/reopen`, send("POST")),
    listBucketTable: (budgetId: string) => request<BucketTable>(`${budgetPath(budgetId)}/buckets`),
    createGroup: (budgetId: string, input: GroupNameInput) => request<BucketGroup>(`${budgetPath(budgetId)}/groups`, send("POST", input)),
    renameGroup: (id: string, input: GroupRenameInput) => request<BucketGroup>(group(id), send("PATCH", input)),
    moveGroup: (id: string, input: MoveInput) => request<BucketGroup>(`${group(id)}/move`, send("POST", input)),
    deleteGroup: (id: string) => request<void>(group(id), send("DELETE")),
    createBucket: (budgetId: string, input: NewBucketInput) => request<Bucket>(`${budgetPath(budgetId)}/buckets`, send("POST", input)),
    openBucket: (id: string) => request<Bucket>(bucket(id)),
    editBucket: (id: string, input: BucketEditInput) => request<Bucket>(bucket(id), send("PATCH", input)),
    revertBucket: (id: string, input: BucketRevertInput) => request<Bucket>(`${bucket(id)}/revert`, send("POST", input)),
    moveBucket: (id: string, input: BucketMoveInput) => request<Bucket>(`${bucket(id)}/move`, send("POST", input)),
    archiveBucket: (id: string) => request<ArchiveResult>(`${bucket(id)}/archive`, send("POST")),
    restoreBucket: (id: string) => request<Bucket>(`${bucket(id)}/restore`, send("POST")),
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
    editTransaction: (id: string, input: TransactionEditInput & RestorePartner, month?: string, version?: string) =>
      request<SavedTransaction>(transaction(id) + registerQuery(month, version), send("PATCH", input)),
    deleteTransaction: (id: string, month?: string, version?: string) =>
      request<DeletedTransaction | undefined>(transaction(id) + registerQuery(month, version), send("DELETE")),
    undoDeletion: (deletionId: string, month?: string) =>
      request<SavedTransaction>(`/api/deletions/${encodeURIComponent(deletionId)}/undo` + registerQuery(month), send("POST")),
    /** The budget's month range and the server's today, "YYYY-MM-DD" (ADR-0007). */
    monthRange: (budgetId: string) => request<MonthRange & { today: string }>(`${budgetPath(budgetId)}/month-range`),
    accountBalances: (budgetId: string, month: string) =>
      request<Record<string, number>>(`${budgetPath(budgetId)}/account-balances?month=${encodeURIComponent(month)}`),
    bucketMonth: (budgetId: string, month: string) => request<BucketMonthView>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}`),
    assign: (bucketId: string, input: AssignInput) => request<BucketMonth>(`${bucket(bucketId)}/assign`, send("POST", input)),
    planRain: (budgetId: string, month: string) => request<RainPlan>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}/rain`),
    /** With `expect`, the preview being confirmed, the server refuses with rain_changed if the plan differs now. */
    rain: (budgetId: string, month: string, expect?: RainPlan) =>
      request<Rain>(`${budgetPath(budgetId)}/months/${encodeURIComponent(month)}/rain`, send("POST", expect === undefined ? undefined : { expect })),
    undoRain: (rainId: string) => request<void>(`/api/rains/${encodeURIComponent(rainId)}/undo`, send("POST")),
    accountMonth: (accountId: string, month: string) => request<AccountMonth>(`${account(accountId)}/months/${encodeURIComponent(month)}`),
  };
}
