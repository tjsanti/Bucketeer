import type { Socket } from "node:net";
import { setImmediate } from "node:timers/promises";
import { BackupError } from "./core/backups.js";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { constants, crc32, deflateRawSync, gzipSync } from "node:zlib";
import { CoreHolder } from "./core-holder.js";
import { BudgetError } from "./core/index.js";
import type { Bucketeer } from "./core/index.js";
import { pagePath, readPage } from "./page.js";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".png": "image/png", ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".woff2": "font/woff2",
};

// The files the build leaves in dist/ui. Font names carry a content hash, so they can be cached forever.
const assets = new Map<string, { content: Buffer; type: string; cache: string }>();
const ui = new URL("./ui/", import.meta.url);
for (const name of readdirSync(ui, { recursive: true, encoding: "utf8" })) {
  const type = types[extname(name)];
  if (type) assets.set(`/ui/${name}`, { content: readFileSync(new URL(name, ui)), type, cache: type === "font/woff2" ? "public, max-age=31536000, immutable" : "no-cache" });
}

// The page's own scripts and styles are inline, so the policy names each by its hash and lets no other run.
const html = assets.get("/ui/index.html")?.content ?? Buffer.alloc(0);
const hashes = (tag: string) => [...html.toString().matchAll(new RegExp(`<${tag}[^>]*>([^]*?)</${tag}>`, "g"))]
  .map((match) => ` 'sha256-${createHash("sha256").update(match[1]!).digest("base64")}'`).join("");
const contentPolicy = `default-src 'self'; script-src${hashes("script")}; style-src${hashes("style")}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
// Compressed once and left open: each response ends the gzip stream with its own data.
const openGzip = gzipSync(html, { finishFlush: constants.Z_SYNC_FLUSH });
const htmlCrc = crc32(html);

class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

const statuses = { invalid_input: 400, not_found: 404, name_taken: 409, balance_not_zero: 409, group_not_empty: 409, bucket_overspent: 409, bucket_changed: 409, group_changed: 409, transaction_changed: 409, account_closed: 409, bucket_archived: 409, bucket_has_future: 409, not_enough_ready: 409, not_enough_available: 409, money_moved: 409, rain_changed: 409 } as const;

function decodeId(segment: string, what: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "invalid_input", `${what} ID is malformed.`);
  }
}

const acceptsGzip = (response: ServerResponse) => /\bgzip\b/.test(String(response.req.headers["accept-encoding"]));

function send(response: ServerResponse, status: number, type: string, cache: string, body: string | Buffer): void {
  const gzip = body.length > 1_000 && /^(?:text|application)\//.test(type) && acceptsGzip(response);
  response.writeHead(status, { "content-type": type, "cache-control": cache, vary: "accept-encoding", ...(gzip && { "content-encoding": "gzip" }) });
  response.end(response.req.method === "HEAD" ? undefined : gzip ? gzipSync(body) : body);
}

function json(response: ServerResponse, status: number, body: unknown): void {
  send(response, status, "application/json; charset=utf-8", "no-store", JSON.stringify(body));
}

function internalError(response: ServerResponse): void {
  json(response, 500, { error: { code: "internal_error", message: "The server could not complete the request." } });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new HttpError(415, "unsupported_media_type", "Use Content-Type: application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 16_384) throw new HttpError(413, "payload_too_large", "Request body is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON.");
  }
}

class RestoreGate {
  busy = false;
  readonly pending = new WeakSet<Socket>();

  async run<T>(replace: () => T) {
    this.busy = true;
    try {
      // Run between poll phases so queued connections are accepted under the guard.
      await setImmediate();
      const result = replace();
      await setImmediate();
      return result;
    } finally {
      this.busy = false;
    }
  }
}

export function createApi(source: Bucketeer | CoreHolder) {
  const cores = source instanceof CoreHolder ? source : new CoreHolder(source);
  const restore = new RestoreGate();
  const server = createServer((request, response) => {
    handle(cores, restore, request, response).catch((error: unknown) => {
      // Answering the error failed too: log it and end the request, cutting it off if the reply had begun.
      console.error(error);
      try {
        if (response.headersSent) response.destroy();
        else internalError(response);
      } catch {
        response.destroy();
      }
    });
  });
  server.on("connection", (socket) => {
    // The request body may arrive after the replacement has finished.
    if (restore.busy) restore.pending.add(socket);
  });
  // A supplied holder belongs to the server. Callers passing a bare core retain ownership.
  if (source instanceof CoreHolder) server.once("close", () => source.close());
  return server;
}

async function handle(cores: CoreHolder, restore: RestoreGate, request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("content-security-policy", contentPolicy);
  const core = cores.current;
  const connectedDuringRestore = restore.pending.delete(request.socket);
  function currentMarker() {
    const state = cores.current;
    return state.status === "ok" ? state.restoreMarker() : state.status ?? "unavailable";
  }
  const marker = currentMarker();
  response.setHeader("x-bucketeer-restore", marker);
  async function readGuardedJson() {
    const body = await readJson(request);
    guard();
    return body;
  }
  function guard() {
    if (connectedDuringRestore || restore.busy || marker !== currentMarker() || core !== cores.current ||
        (request.headers["x-bucketeer-restore"] ?? marker) !== marker) {
      response.setHeader("x-bucketeer-restore", currentMarker());
      const reason = "The database is being replaced or has changed.";
      throw new HttpError(409, "restore_conflict", `${reason} Your change was not saved. Reload and try again.`);
    }
  }
  try {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    const read = request.method === "GET" || request.method === "HEAD";
    const asset = assets.get(pathname);
    if (asset && read) {
      send(response, 200, asset.type, asset.cache, asset.content);
      return;
    }
    const last = /(?:^|; )bucketeer-budget=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
    const page = pagePath.exec(pathname.replace(/^\/api\/page(?=\/)/, ""));
    // "/" opens the last budget shown.
    if (page?.[2] && core.status === "ok" && core.listBudgets().some(({ id }) => id === page[2])) {
      response.setHeader("set-cookie", `bucketeer-budget=${page[2]}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`);
    }
    if (page && !pathname.startsWith("/api/") && html.length && read) {
      const gzip = acceptsGzip(response);
      response.writeHead(200, { "content-type": types[".html"], "cache-control": "no-store", vary: "accept-encoding", ...(gzip && { "content-encoding": "gzip" }) });
      // The code and styles set off while the data is read.
      response.write(gzip ? openGzip : html);
      await setImmediate();
      let data = "";
      try {
        // Without data, as in Recovery, the page asks for it and shows the answer. A "<" could end the script early.
        if (core.status === "ok") data = JSON.stringify({ marker, page: readPage(core, page, searchParams.get("month"), last) }).replaceAll("<", "\\u003c");
      } catch (error) {
        console.error(error);
      }
      const rest = Buffer.from(`<script type="application/json" id="page-data">${data}</script>`);
      const trailer = Buffer.alloc(8);
      trailer.writeUInt32LE(crc32(rest, htmlCrc));
      trailer.writeUInt32LE(html.length + rest.length, 4);
      response.end(gzip ? Buffer.concat([deflateRawSync(rest), trailer]) : rest);
      return;
    }
    if (core.status !== "ok") {
      if (!core.status) throw new HttpError(503, "unavailable", core.reason);
      if (pathname === "/health" && request.method === "GET") {
        json(response, 200, { status: core.status, reason: core.reason });
        return;
      }
      if (core.backups && request.method === "GET") {
        if (pathname === "/startup/backups") {
          json(response, 200, core.backups.list());
          return;
        }
        if (pathname.startsWith("/startup/backups/")) {
          json(response, 200, core.backups.preview(decodeId(pathname.slice("/startup/backups/".length), "Backup")));
          return;
        }
      }
      if (pathname.startsWith("/startup/") && request.method === "POST") {
        const next = core.resume(pathname.slice("/startup/".length), await readGuardedJson());
        cores.replace(next);
        response.setHeader("x-bucketeer-restore", currentMarker());
        if (next.status !== "ok") throw new HttpError(503, next.status, next.reason);
        json(response, 200, { status: "ok" });
        return;
      }
      throw new HttpError(503, core.status, core.reason);
    }
    if (pathname.startsWith("/startup/")) {
      throw new HttpError(409, "already_running", "Bucketeer is running normally. There is nothing to recover or upgrade.");
    }
    if (request.method !== "GET" && request.method !== "HEAD") guard();
    if (request.method === "GET" && pathname === "/health") {
      try {
        json(response, 200, core.health());
      } catch {
        json(response, 503, { error: { code: "unhealthy", message: "Database is unavailable." } });
      }
      return;
    }
    if (page && request.method === "GET") {
      json(response, 200, readPage(core, page, searchParams.get("month"), last));
      return;
    }
    // The UI asks for its refreshed page with the write. A failed read must never turn a committed save into an error.
    function saved(status: number, result?: object) {
      const target = request.headers["x-bucketeer-page"];
      if (typeof target !== "string") {
        if (status === 204) response.writeHead(204, { "cache-control": "no-store" }).end();
        else json(response, status, result);
        return;
      }
      let next = null;
      try {
        const url = new URL(target, "http://localhost");
        const match = pagePath.exec(url.pathname);
        if (match && core.status === "ok") next = readPage(core, match, url.searchParams.get("month"), last);
      } catch (error) {
        console.error(error);
      }
      json(response, status === 204 ? 200 : status, { ...result, page: next });
    }
    if (request.method === "DELETE" && pathname.startsWith("/api/backups/")) {
      core.deleteBackup(pathname.slice("/api/backups/".length));
      saved(204);
      return;
    }
    if (pathname === "/api/backups/settings" && request.method === "GET") {
      json(response, 200, core.backupSettings());
      return;
    }
    if (pathname === "/api/backups/settings" && request.method === "PATCH") {
      saved(200, core.updateBackupSettings(await readGuardedJson()));
      return;
    }
    const backupRoute = /^\/api\/backups\/([^/]+)(\/restore)?$/.exec(pathname);
    if (backupRoute?.[1] && !backupRoute[2] && request.method === "GET") {
      json(response, 200, core.previewBackup(decodeId(backupRoute[1], "Backup")));
      return;
    }
    if (backupRoute?.[1] && backupRoute[2] && request.method === "POST") {
      await readGuardedJson();
      const id = decodeId(backupRoute[1], "Backup");
      const undo = await restore.run(() => core.restoreBackup(id));
      response.setHeader("x-bucketeer-restore", currentMarker());
      saved(200, undo);
      return;
    }
    if (pathname === "/api/backups" && request.method === "GET") {
      json(response, 200, core.listBackups());
      return;
    }
    if (pathname === "/api/backups" && request.method === "POST") {
      await readGuardedJson();
      saved(201, core.takeBackup());
      return;
    }
    if (pathname === "/api/budgets" && request.method === "GET") {
      json(response, 200, core.listBudgets());
      return;
    }
    if (pathname === "/api/budgets" && request.method === "POST") {
      const budget = core.createBudget(await readGuardedJson());
      response.setHeader("location", `/api/budgets/${budget.id}`);
      json(response, 201, budget);
      return;
    }
    const budgetAccounts = /^\/api\/budgets\/([^/]+)\/accounts$/.exec(pathname)?.[1];
    if (budgetAccounts && request.method === "GET") {
      json(response, 200, core.listAccounts(decodeId(budgetAccounts, "Budget")));
      return;
    }
    if (budgetAccounts && request.method === "POST") {
      const account = core.createAccount(decodeId(budgetAccounts, "Budget"), await readGuardedJson());
      response.setHeader("location", `/api/accounts/${encodeURIComponent(account.id)}`);
      saved(201, account);
      return;
    }
    const budgetReady = /^\/api\/budgets\/([^/]+)\/ready-to-assign$/.exec(pathname)?.[1];
    if (budgetReady && request.method === "GET") {
      json(response, 200, { readyToAssign: core.readyToAssign(decodeId(budgetReady, "Budget")) });
      return;
    }
    const budgetPayees = /^\/api\/budgets\/([^/]+)\/payees$/.exec(pathname)?.[1];
    if (budgetPayees && request.method === "GET") {
      json(response, 200, core.payees(decodeId(budgetPayees, "Budget")));
      return;
    }
    // Recent activity: ?limit=n, the ten newest by default.
    const budgetTransactions = /^\/api\/budgets\/([^/]+)\/transactions$/.exec(pathname)?.[1];
    if (budgetTransactions && request.method === "GET") {
      const limit = searchParams.get("limit");
      const read = limit === null ? 10 : /^\d{1,9}$/.test(limit) ? Number(limit) : limit;
      json(response, 200, core.listBudgetTransactions(decodeId(budgetTransactions, "Budget"), { limit: read }));
      return;
    }
    const budgetRange = /^\/api\/budgets\/([^/]+)\/month-range$/.exec(pathname)?.[1];
    if (budgetRange && request.method === "GET") {
      // With the range, the server's today: clients default new dates to it, never their own clock (ADR-0007).
      json(response, 200, { ...core.monthRange(decodeId(budgetRange, "Budget")), today: core.today() });
      return;
    }
    const budgetBalances = /^\/api\/budgets\/([^/]+)\/account-balances$/.exec(pathname)?.[1];
    if (budgetBalances && request.method === "GET") {
      const month = searchParams.get("month");
      json(response, 200, core.accountBalances(decodeId(budgetBalances, "Budget"), month ?? ""));
      return;
    }
    const budgetRain = /^\/api\/budgets\/([^/]+)\/months\/([^/]+)\/rain$/.exec(pathname);
    if (budgetRain?.[1] && budgetRain[2]) {
      const [budgetId, month] = [decodeId(budgetRain[1], "Budget"), decodeId(budgetRain[2], "Month")];
      if (request.method === "GET") {
        json(response, 200, core.planRain(budgetId, month));
        return;
      }
      if (request.method === "POST") {
        // The body, { expect: plan }, is optional: without one the server rains whatever the plan is now.
        const body = request.headers["content-type"] === undefined ? undefined : await readGuardedJson();
        saved(201, core.rain(budgetId, month, body));
        return;
      }
    }
    const rainUndo = /^\/api\/rains\/([^/]+)\/undo$/.exec(pathname)?.[1];
    if (rainUndo && request.method === "POST") {
      core.undoRain(decodeId(rainUndo, "Rain"));
      saved(204);
      return;
    }
    const budgetMonth = /^\/api\/budgets\/([^/]+)\/months\/([^/]+)$/.exec(pathname);
    if (budgetMonth?.[1] && budgetMonth[2] && request.method === "GET") {
      json(response, 200, core.bucketMonth(decodeId(budgetMonth[1], "Budget"), decodeId(budgetMonth[2], "Month")));
      return;
    }
    const accountMonth = /^\/api\/accounts\/([^/]+)\/months\/([^/]+)$/.exec(pathname);
    if (accountMonth?.[1] && accountMonth[2] && request.method === "GET") {
      json(response, 200, core.accountMonth(decodeId(accountMonth[1], "Account"), decodeId(accountMonth[2], "Month")));
      return;
    }
    const reconcile = /^\/api\/accounts\/([^/]+)\/reconcile$/.exec(pathname)?.[1];
    if (reconcile && request.method === "GET") {
      json(response, 200, core.reconcileTransactions(decodeId(reconcile, "Account"), searchParams.get("date") ?? ""));
      return;
    }
    if (reconcile && request.method === "POST") {
      json(response, 200, core.finishReconcile(decodeId(reconcile, "Account"), await readGuardedJson()));
      return;
    }
    const registerMonth = searchParams.get("registerMonth") ?? undefined;
    const accountTransactions = /^\/api\/accounts\/([^/]+)\/transactions$/.exec(pathname)?.[1];
    if (accountTransactions && request.method === "GET") {
      json(response, 200, core.listTransactions(decodeId(accountTransactions, "Account")));
      return;
    }
    if (accountTransactions && request.method === "POST") {
      const id = decodeId(accountTransactions, "Account");
      const created = core.addTransaction(id, await readGuardedJson(), registerMonth);
      response.setHeader("location", `/api/transactions/${encodeURIComponent(created.id)}`);
      json(response, 201, created);
      return;
    }
    const version = searchParams.get("version") ?? undefined;
    const preview = /^\/api\/transactions\/([^/]+)\/preview$/.exec(pathname)?.[1];
    if (preview && request.method === "POST") {
      json(response, 200, core.previewTransaction(decodeId(preview, "Transaction"), await readGuardedJson()));
      return;
    }
    const deletion = /^\/api\/deletions\/([^/]+)\/undo$/.exec(pathname)?.[1];
    if (deletion && request.method === "POST") {
      json(response, 200, core.undoDeletion(decodeId(deletion, "Deletion"), registerMonth));
      return;
    }
    const transactionRoute = /^\/api\/transactions\/([^/]+)$/.exec(pathname)?.[1];
    if (transactionRoute && ["GET", "PATCH", "DELETE"].includes(request.method ?? "")) {
      const id = decodeId(transactionRoute, "Transaction");
      if (request.method === "GET") json(response, 200, core.openTransaction(id));
      else if (request.method === "PATCH") json(response, 200, core.editTransaction(id, await readGuardedJson(), registerMonth, version, searchParams.get("reconcileDate") ?? undefined));
      else {
        const snapshot = core.deleteTransaction(id, registerMonth, version);
        if (snapshot) {
          json(response, 200, snapshot);
          return;
        }
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
      }
      return;
    }
    const accountRoute = /^\/api\/accounts\/([^/]+)(?:\/(close|reopen))?$/.exec(pathname);
    if (accountRoute?.[1]) {
      const id = decodeId(accountRoute[1], "Account");
      const action = accountRoute[2];
      if (!action && request.method === "GET") {
        json(response, 200, core.openAccount(id));
        return;
      }
      if (!action && request.method === "PATCH") {
        saved(200, core.editAccount(id, await readGuardedJson()));
        return;
      }
      if (action && request.method === "POST") {
        saved(200, action === "close" ? core.closeAccount(id) : core.reopenAccount(id));
        return;
      }
    }
    const budgetBuckets = /^\/api\/budgets\/([^/]+)\/(buckets|groups)$/.exec(pathname);
    if (budgetBuckets?.[1]) {
      const budgetId = decodeId(budgetBuckets[1], "Budget");
      if (budgetBuckets[2] === "buckets" && request.method === "GET") {
        json(response, 200, core.listBucketTable(budgetId));
        return;
      }
      if (budgetBuckets[2] === "buckets" && request.method === "POST") {
        const bucket = core.createBucket(budgetId, await readGuardedJson());
        response.setHeader("location", `/api/buckets/${encodeURIComponent(bucket.id)}`);
        saved(201, bucket);
        return;
      }
      if (budgetBuckets[2] === "groups" && request.method === "POST") {
        const group = core.createGroup(budgetId, await readGuardedJson());
        response.setHeader("location", `/api/groups/${encodeURIComponent(group.id)}`);
        saved(201, group);
        return;
      }
    }
    const groupRoute = /^\/api\/groups\/([^/]+)(?:\/(move))?$/.exec(pathname);
    if (groupRoute?.[1]) {
      const id = decodeId(groupRoute[1], "Group");
      if (!groupRoute[2] && request.method === "PATCH") {
        saved(200, core.renameGroup(id, await readGuardedJson()));
        return;
      }
      if (!groupRoute[2] && request.method === "DELETE") {
        core.deleteGroup(id);
        saved(204);
        return;
      }
      if (groupRoute[2] && request.method === "POST") {
        saved(200, core.moveGroup(id, await readGuardedJson()));
        return;
      }
    }
    const bucketAssign = /^\/api\/buckets\/([^/]+)\/assign$/.exec(pathname)?.[1];
    if (bucketAssign && request.method === "POST") {
      saved(200, core.assign(decodeId(bucketAssign, "Bucket"), await readGuardedJson()));
      return;
    }
    const bucketRoute = /^\/api\/buckets\/([^/]+)(?:\/(move|archive|restore|revert))?$/.exec(pathname);
    if (bucketRoute?.[1]) {
      const id = decodeId(bucketRoute[1], "Bucket");
      const action = bucketRoute[2];
      if (!action && request.method === "GET") {
        json(response, 200, core.openBucket(id));
        return;
      }
      if (!action && request.method === "PATCH") {
        saved(200, core.editBucket(id, await readGuardedJson()));
        return;
      }
      if (action && request.method === "POST") {
        saved(200, action === "move" ? core.moveBucket(id, await readGuardedJson())
          : action === "revert" ? core.revertBucket(id, await readGuardedJson())
          : action === "archive" ? core.archiveBucket(id) : core.restoreBucket(id));
        return;
      }
    }
    const match = /^\/api\/budgets\/([^/]+)$/.exec(pathname);
    if (match?.[1]) {
      const id = decodeId(match[1], "Budget");
      if (request.method === "GET") {
        json(response, 200, core.openBudget(id));
        return;
      }
      if (request.method === "PUT") {
        json(response, 200, core.renameBudget(id, await readGuardedJson()));
        return;
      }
    }
    throw new HttpError(404, "not_found", "Route not found.");
  } catch (error) {
    if (error instanceof BackupError) {
      json(response, 500, { error: { code: "backup_failed", message: error.message } });
    } else if (error instanceof BudgetError) {
      json(response, statuses[error.code], { error: { code: error.code, message: error.message, ...(error.field && { field: error.field }) } });
    } else if (error instanceof HttpError) {
      json(response, error.status, { error: { code: error.code, message: error.message } });
    } else {
      console.error(error);
      internalError(response);
    }
  }
}
