import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openBucketeer } from "../src/core/index.js";

function tempDatabase(t: TestContext, prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), `bucketeer-${prefix}-`));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); });
  return join(directory, "budget.sqlite");
}

async function startServer(t: TestContext, databasePath = ":memory:", backupDir = "") {
  const child = spawn(process.execPath, [resolve("dist/server.js")], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", BUCKETEER_BACKUP_DIR: backupDir, DATABASE_PATH: databasePath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const line = await Promise.race([
      once(lines, "line", { signal: t.signal }).then(([value]) => String(value)),
      exited.then(() => { throw new Error(`Server exited before listening: ${stderr}`); }),
    ]);
    const port = Number(/port (\d+)/.exec(line)?.[1]);
    assert.ok(port, line);
    return { child, exited, port };
  } finally {
    lines.close();
  }
}

async function openConnection(t: TestContext, port: number) {
  const socket = connect(port, "127.0.0.1");
  t.after(() => { socket.destroy(); });
  await once(socket, "connect");
  // A forced shutdown can reset a socket with an unfinished request.
  socket.on("error", () => {});
  socket.resume();
  return socket;
}

/** Sends all but the last character of a budget body and waits for the server's 100 Continue, which shows the request is under way. */
async function startBudgetPost(t: TestContext, socket: Socket, body: string): Promise<() => void> {
  const continued = once(socket, "data", { signal: t.signal });
  socket.write(`POST /api/budgets HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nExpect: 100-continue\r\n\r\n${body.slice(0, -1)}`);
  assert.match(String((await continued)[0]), /100 Continue/);
  return () => { socket.write(body.slice(-1)); };
}

/** Completes a request on a fresh connection, so the server has read whatever other connections sent before it. */
async function probe(t: TestContext, port: number): Promise<void> {
  const health = request(`http://127.0.0.1:${port}/health`, { agent: false });
  const response = once(health, "response", { signal: t.signal });
  health.end();
  const [received] = await response;
  received.resume();
  await once(received, "end", { signal: t.signal });
}

async function waitForRefusal(t: TestContext, port: number): Promise<void> {
  const deadline = performance.now() + 1_000;
  while (performance.now() < deadline) {
    const socket = connect(port, "127.0.0.1");
    try {
      await once(socket, "connect");
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // A probe still queued when the listener closes is reset; the next one is refused.
      if (code !== "ECONNRESET") {
        assert.equal(code, "ECONNREFUSED");
        return;
      }
    } finally {
      socket.destroy();
    }
    await delay(10, undefined, { signal: t.signal });
  }
  assert.fail("Server still accepts connections after the shutdown signal");
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal} exits promptly without outstanding connections`, { timeout: 4_000 }, async (t) => {
    const { child, exited } = await startServer(t);
    const started = performance.now();
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - started < 2_000, "Shutdown waited unnecessarily");
  });

  for (const pending of ["silent connection", "incomplete headers", "incomplete body"] as const) {
    test(`${signal} closes ${pending} at the five-second shutdown deadline`, { timeout: 9_000 }, async (t) => {
      const databasePath = tempDatabase(t, "shutdown");
      const { child, exited, port } = await startServer(t, databasePath);
      const socket = await openConnection(t, port);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      if (pending === "incomplete headers") {
        socket.write("GET /health HTTP/1.1\r\nHost: localhost\r\n");
        await probe(t, port);
      }
      if (pending === "incomplete body") await startBudgetPost(t, socket, '{"name":"Household"}');
      assert.ok(existsSync(`${databasePath}-wal`));
      const started = performance.now();
      child.kill(signal);
      await waitForRefusal(t, port);
      assert.deepEqual(await exited, [0, null]);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 7_000, `Shutdown took ${elapsed} ms`);
      if (pending !== "silent connection") assert.ok(elapsed >= 4_900, `Request was cut off after ${elapsed} ms`);
      await closed;
      assert.equal(existsSync(`${databasePath}-wal`), false, "Database WAL was not cleaned up");
      assert.equal(existsSync(`${databasePath}-shm`), false, "Database shared memory was not cleaned up");
    });
  }

  test(`${signal} sent again during the grace period stops the server at once`, { timeout: 4_000 }, async (t) => {
    const { child, exited, port } = await startServer(t);
    await startBudgetPost(t, await openConnection(t, port), '{"name":"Household"}');
    const started = performance.now();
    child.kill(signal);
    await waitForRefusal(t, port);
    child.kill(signal);
    assert.deepEqual(await exited, [null, signal]);
    assert.ok(performance.now() - started < 2_000, "The second signal did not stop the server");
  });

  const other = signal === "SIGTERM" ? "SIGINT" : "SIGTERM";
  test(`${other} after ${signal} neither stops the server early nor extends the deadline`, { timeout: 9_000 }, async (t) => {
    const { child, exited, port } = await startServer(t);
    await startBudgetPost(t, await openConnection(t, port), '{"name":"Household"}');
    const started = performance.now();
    child.kill(signal);
    await waitForRefusal(t, port);
    child.kill(other);
    assert.deepEqual(await exited, [0, null]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 4_900 && elapsed < 7_000, `Shutdown took ${elapsed} ms`);
  });

  test(`${signal} lets an in-flight request finish and preserves its saved budget after restart`, { timeout: 9_000 }, async (t) => {
    const databasePath = tempDatabase(t, "shutdown-save");
    const { child, exited, port } = await startServer(t, databasePath);
    const body = JSON.stringify({ name: "Household" });
    const agent = new Agent({ keepAlive: true });
    const pending = request(`http://127.0.0.1:${port}/api/budgets`, {
      method: "POST", agent,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), expect: "100-continue" },
    });
    t.after(() => { pending.destroy(); agent.destroy(); });
    const response = once(pending, "response", { signal: t.signal });
    void response.catch(() => {});
    const continued = once(pending, "continue", { signal: t.signal });
    pending.write(body.slice(0, -1));
    await continued;
    const started = performance.now();
    child.kill(signal);
    await waitForRefusal(t, port);
    pending.end(body.slice(-1));
    const [received] = await response;
    assert.equal(received.statusCode, 201);
    const chunks: Buffer[] = [];
    for await (const chunk of received) chunks.push(chunk);
    const saved = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(saved.name, "Household");
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - started < 2_000, "Shutdown waited after the request completed");
    assert.equal(existsSync(`${databasePath}-wal`), false, "Database WAL was not cleaned up");
    const restarted = await startServer(t, databasePath);
    const budgets = await fetch(`http://127.0.0.1:${restarted.port}/api/budgets`);
    assert.deepEqual(await budgets.json(), [saved]);
    restarted.child.kill(signal);
    assert.deepEqual(await restarted.exited, [0, null]);
  });
}

for (const ended of ["before", "after"] as const) {
  test(`shutdown lets a response ended ${ended} the signal finish flushing while other connections close`, { timeout: 20_000 }, async (t) => {
    const databasePath = tempDatabase(t, "shutdown-flush");
    // Megabytes of budgets, far more than the socket buffers hold while the client isn't reading.
    const seed = openBucketeer(databasePath);
    for (let i = 0; i < 20_000; i++) seed.createBudget({ name: `Budget ${i}`.padEnd(120, ".") });
    seed.close();
    const { child, exited, port } = await startServer(t, databasePath);
    const large = connect(port, "127.0.0.1");
    t.after(() => { large.destroy(); });
    large.pause();
    await once(large, "connect");
    large.write("GET /api/budgets HTTP/1.1\r\nHost: localhost\r\n");
    const small = await openConnection(t, port);
    const finishSmall = await startBudgetPost(t, small, JSON.stringify({ name: "Household" }));

    const received: Buffer[] = [];
    const endLarge = async () => {
      const arrived = once(large, "readable", { signal: t.signal });
      large.write("\r\n");
      await arrived;
      const first = large.read() as Buffer;
      received.push(first);
      // The whole list is a single chunk, so the response is ended once any of it has been sent.
      const chunkSize = /^HTTP\/1\.1 200[^]*?\r\n\r\n([0-9a-f]+)\r\n/.exec(first.toString("latin1"))?.[1];
      assert.ok(chunkSize && parseInt(chunkSize, 16) > 1_000_000, "Budgets were not sent as one large chunk");
    };
    if (ended === "before") await endLarge();
    const started = performance.now();
    child.kill("SIGTERM");
    await waitForRefusal(t, port);
    if (ended === "after") await endLarge();
    const answered = once(small, "data", { signal: t.signal });
    finishSmall();
    assert.match(String((await answered)[0]), /^HTTP\/1\.1 201/);

    for await (const chunk of large) received.push(chunk as Buffer);
    const text = Buffer.concat(received).toString("utf8");
    assert.match(text, /^HTTP\/1\.1 200/);
    assert.ok(text.includes("Budget 19999"), `Response was cut off after ${text.length} bytes`);
    assert.ok(text.endsWith("\r\n0\r\n\r\n"), `Response was cut off after ${text.length} bytes`);
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - started < 4_000, "Shutdown waited for the deadline after the response flushed");
  });
}

test("a manual backup captures all budgets and a consistent cut of ongoing WAL writes", async (t) => {
  const database = tempDatabase(t, "backup");
  const { port } = await startServer(t, database);
  const url = `http://127.0.0.1:${port}/api/backups`;
  const writer = openBucketeer(database);
  t.after(() => writer.close());
  const first = writer.createBudget({ name: "Home" });
  writer.createBudget({ name: "Work" });
  const account = writer.createAccount(first.id, { name: "Cash", type: "cash", startingBalance: 0 });
  const add = () => writer.addTransaction(account.id, { amount: 100, category: { kind: "income" } });
  add();
  const timer = setInterval(add, 1);
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    .finally(() => clearInterval(timer));
  assert.equal(response.status, 201);
  const backup = await response.json();
  assert.equal(backup.kind, "manual");
  assert.equal(backup.budgetCount, 2);
  assert.equal(backup.schemaVersion, 5);
  assert.match(backup.version, /^\d+\.\d+\.\d+/);
  const folder = join(dirname(database), "backups");
  const file = join(folder, backup.id + ".sqlite");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(file).size, backup.size);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(copy.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(copy.prepare("SELECT count(*) AS n FROM budgets").get()?.n, 2);
    const count = Number(copy.prepare("SELECT count(*) AS n FROM transactions").get()?.n);
    assert.ok(count >= 1 && count * 100 <= writer.openAccount(account.id).balance);
  } finally {
    copy.close();
  }
  assert.deepEqual(await (await fetch(url)).json(), { folder, backups: [backup], lastError: null });
});

test("an unusable backup folder reports the failure until a successful retry", async (t) => {
  const database = tempDatabase(t, "failed-backup");
  const folder = database + ".copies";
  writeFileSync(folder, "occupied");
  const { port } = await startServer(t, database, folder);
  const url = `http://127.0.0.1:${port}/api/backups`;
  const take = () => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const failed = await take();
  assert.equal(failed.status, 500);
  const { error } = await failed.json();
  assert.equal(error.code, "backup_failed");
  assert.match(error.message, /already exists|not a directory/i);
  const failedList = await (await fetch(url)).json();
  assert.equal(failedList.lastError, error.message);
  assert.deepEqual(failedList.backups, []);
  rmSync(folder);
  const saved = await (await take()).json();
  assert.equal(saved.kind, "manual");
  assert.deepEqual(await (await fetch(url)).json(), { folder, backups: [saved], lastError: null });
});

test("backup CLI creates and lists newest first in text and JSON and fails for an unusable folder", async (t) => {
  const database = tempDatabase(t, "backup-cli");
  const folder = database + ".copies";
  const { port } = await startServer(t, database, folder);
  const cli = (...args: string[]) => execFileSync(process.execPath, [
    resolve("dist/cli.js"), "--url", `http://127.0.0.1:${port}`, "backup", ...args,
  ], { encoding: "utf8", stdio: "pipe" }).trim();
  const first = JSON.parse(cli("--json"));
  assert.equal(first.kind, "manual");
  const text = cli();
  assert.match(text, /manual.*bytes/);
  assert.ok(cli("list").startsWith(text));
  const entries = JSON.parse(cli("list", "--json")).backups;
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1], first);
  assert.deepEqual(JSON.parse(cli("preview", first.id, "--json")).budgets, []);
  assert.throws(() => cli("delete", first.id));
  assert.equal(JSON.parse(cli("list", "--json")).backups.length, 2);
  assert.deepEqual(JSON.parse(cli("delete", first.id, "--confirm", "DELETE", "--json")), { id: first.id, deleted: true });
  assert.equal(JSON.parse(cli("list", "--json")).backups.length, 1);
  rmSync(folder, { recursive: true });
  writeFileSync(folder, "occupied");
  for (const args of [[], ["list"]]) {
    assert.throws(() => cli(...args, "--json"), (error: unknown) => {
      const result = error as { status: number; stdout: string };
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stdout).error.code, "backup_failed");
      return true;
    });
  }
});

test("a copy that fails SQLite integrity checks is never published", async (t) => {
  const database = tempDatabase(t, "invalid-backup");
  const { port } = await startServer(t, database);
  const url = `http://127.0.0.1:${port}/api/backups`;
  const client = new DatabaseSync(database);
  try {
    client.exec("PRAGMA ignore_check_constraints = ON; INSERT INTO budgets VALUES ('bad', '', '2026-01-01', '2026-01-01')");
  } finally {
    client.close();
  }
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 500);
  const state = await (await fetch(url)).json();
  assert.match(state.lastError, /integrity|constraint/i);
  assert.deepEqual(state.backups, []);
});

test("CLI restores without a restart and refuses writes started before the restore", async (t) => {
  const { port } = await startServer(t, tempDatabase(t, "restore"));
  const url = `http://127.0.0.1:${port}`;
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [resolve("dist/cli.js"), "--url", url, ...args, "--json"], { encoding: "utf8" }));
  const saved = cli("backup");
  const before = await fetch(url + "/api/budgets");
  const marker = before.headers.get("x-bucketeer-restore");
  const socket = await openConnection(t, port);
  const finish = await startBudgetPost(t, socket, '{"name":"Too late"}');
  cli("budget", "save", "--name", "Later");
  const undo = cli("backup", "restore", saved.id);
  assert.equal(undo.kind, "pre-restore");
  const refused = once(socket, "data");
  finish();
  assert.match(String((await refused)[0]), /restore_conflict/);
  assert.ok(marker);
  const stale = await fetch(url + "/api/budgets", {
    method: "POST", headers: { "content-type": "application/json", "x-bucketeer-restore": marker }, body: '{"name":"Stale"}',
  });
  assert.equal((await stale.json()).error.code, "restore_conflict");
  assert.deepEqual(cli("budget", "list"), []);
  cli("backup", "restore", undo.id);
  assert.equal(cli("budget", "list")[0].name, "Later");
});

test("a write sent during restore cannot land in the restored database", async (t) => {
  const database = tempDatabase(t, "during-restore");
  const { port } = await startServer(t, database);
  const url = `http://127.0.0.1:${port}/api`;
  const post = (path: string) => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"During restore"}',
  });
  const backup = await (await post("/backups")).json();
  const lock = new DatabaseSync(database);
  t.after(() => { if (lock.isOpen) lock.close(); });
  lock.exec("BEGIN IMMEDIATE");
  const restoring = post(`/backups/${backup.id}/restore`);
  // Hold the write lock until the undo copy exists and the concurrent write has arrived.
  const folder = join(dirname(database), "backups");
  const deadline = performance.now() + 2000;
  while (!readdirSync(folder).some((name) => name.startsWith("pre-restore-"))) {
    assert.ok(performance.now() < deadline, "waiting for pre-restore backup");
    await delay(5);
  }
  const write = post("/budgets");
  await delay(50);
  lock.close();
  assert.equal((await restoring).status, 200);
  assert.equal((await (await write).json()).error.code, "restore_conflict");
  assert.deepEqual(await (await fetch(url + "/budgets")).json(), []);
});

test("a server catches up at startup and checks the current schedule while running", { timeout: 12000 }, async (t) => {
  const database = tempDatabase(t, "catch-up");
  const core = openBucketeer(database, { now: () => new Date("2025-01-01") });
  core.takeBackup();
  core.createBudget({ name: "Home" });
  core.close();
  const { port } = await startServer(t, database);
  const url = `http://127.0.0.1:${port}`;
  const list = async () => (await (await fetch(url + "/api/backups")).json()).backups;
  assert.equal((await list())[0].kind, "scheduled");
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    resolve("dist/cli.js"), "--url", url, ...args, "--json",
  ], { encoding: "utf8" }));
  assert.deepEqual(cli("backup", "settings", "--interval", "off", "--daily", "2"), { intervalHours: null, daily: 2, weekly: 8 });
  assert.equal(cli("status").backups.state, "off");
  cli("budget", "save", "--name", "Work");
  cli("backup", "settings", "--interval", "0.0003");
  assert.equal(cli("backup", "settings").daily, 2);
  for (let attempt = 0; attempt < 40 && (await list())[0].budgetCount !== 2; attempt++) await delay(100);
  assert.equal((await list())[0].budgetCount, 2);
});

function olderDatabase(t: TestContext) {
  const file = tempDatabase(t, "upgrade");
  const core = openBucketeer(file);
  core.createBudget({ name: "Before" });
  core.close();
  const database = new DatabaseSync(file);
  database.exec("ALTER TABLE accounts DROP COLUMN last_reconciled_date; PRAGMA user_version = 4");
  database.close();
  return file;
}

test("startup: upgrading saves the prior schema and budgets before migrating", async (t) => {
  const file = olderDatabase(t);
  const { port } = await startServer(t, file);
  const url = `http://127.0.0.1:${port}/api/backups`;
  const [saved] = (await (await fetch(url)).json()).backups;
  assert.equal(saved?.kind, "pre-upgrade");
  assert.equal(saved.schemaVersion, 4);
  assert.deepEqual((await (await fetch(url + "/" + saved.id)).json()).budgets, ["Before"]);
});

test("startup: the local fallback stays visible and restorable while the backup folder is broken", async (t) => {
  const file = olderDatabase(t);
  const folder = file + ".copies";
  writeFileSync(folder, "blocked");
  const { port } = await startServer(t, file, folder);
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await (await fetch(url + "/health")).json()).backups.state, "failed");
  const [saved] = (await (await fetch(url + "/api/backups")).json()).backups;
  assert.equal(saved.kind, "pre-upgrade");
  assert.equal(saved.fallback, true);
  const listed = execFileSync(process.execPath, ["dist/cli.js", "--url", url, "backup", "list", "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(listed).backups[0].id, saved.id);
  const backup = url + "/api/backups/" + saved.id;
  assert.deepEqual((await (await fetch(backup)).json()).budgets, ["Before"]);
  assert.equal((await post(backup + "/restore")).status, 200);
  rmSync(folder);
  assert.equal((await (await fetch(url + "/api/backups")).json()).backups.length, 2);
});

function post(url: string, input = {}) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
}

for (const action of ["retry", "upgrade"]) {
  test(`startup: Upgrade waiting blocks migration until ${action} succeeds`, async (t) => {
    const file = olderDatabase(t);
    const folder = file + ".copies";
    writeFileSync(folder, "blocked");
    writeFileSync(file + ".backups", "blocked");
    const { port } = await startServer(t, file, folder);
    const url = `http://127.0.0.1:${port}`;
    assert.equal((await (await fetch(url + "/health")).json()).status, "upgrade_waiting");
    assert.match(execFileSync(process.execPath, ["dist/cli.js", "--url", url, "status"], { encoding: "utf8" }), /Upgrade waiting/);
    assert.equal((await (await post(url + "/api/budgets")).json()).error.code, "upgrade_waiting");
    assert.equal((await post(url + "/startup/upgrade", { confirmation: "yes" })).status, 400);
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 4);
    db.close();
    if (action === "retry") rmSync(folder);
    assert.equal((await post(url + "/startup/" + action, { confirmation: "UPGRADE" })).status, 200);
    assert.equal((await (await fetch(url + "/api/budgets")).json())[0].name, "Before");
    assert.equal((await (await fetch(url + "/api/backups")).json()).backups.length, action === "retry" ? 1 : 0);
  });
}

test("startup: a missing database stays missing until a valid backup is restored", async (t) => {
  const file = tempDatabase(t, "missing");
  const core = openBucketeer(file);
  core.createBudget({ name: "Saved" });
  const saved = core.takeBackup();
  core.close();
  rmSync(file);
  const { port } = await startServer(t, file);
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await (await fetch(url + "/health")).json()).status, "recovery");
  assert.equal((await (await fetch(url + "/api/backups")).json()).error.code, "recovery");
  assert.equal((await (await fetch(url + "/startup/backups")).json()).backups[0].id, saved.id);
  assert.deepEqual((await (await fetch(url + "/startup/backups/" + saved.id)).json()).budgets, ["Saved"]);
  assert.equal((await post(url + "/startup/restore", { id: "missing" })).ok, false);
  assert.equal(existsSync(file), false);
  assert.equal((await post(url + "/startup/restore", { id: saved.id })).status, 200);
  assert.equal((await (await fetch(url + "/api/budgets")).json())[0].name, "Saved");
});

for (const action of ["restore", "empty"]) {
  test(`startup: Recovery keeps the original database and sidecars before ${action}`, async (t) => {
    const file = tempDatabase(t, "damaged");
    const core = openBucketeer(file);
    core.createBudget({ name: "Saved" });
    const saved = core.takeBackup();
    const { folder } = core.listBackups();
    core.close();
    const suffixes = ["", "-wal", "-shm", "-journal"];
    for (const suffix of suffixes) writeFileSync(file + suffix, "original" + suffix);
    const { port } = await startServer(t, file);
    const url = `http://127.0.0.1:${port}`;
    assert.equal((await (await fetch(url + "/health")).json()).status, "recovery");
    assert.equal((await post(url + "/startup/empty", { confirmation: "yes" })).status, 400);
    for (const suffix of suffixes) assert.equal(readFileSync(file + suffix, "utf8"), "original" + suffix);
    assert.equal((await post(url + "/startup/" + action, { id: saved.id, confirmation: "EMPTY" })).status, 200);
    const generation = (await fetch(url + "/health")).headers.get("x-bucketeer-restore");
    assert.ok(generation?.startsWith(action + "-"));
    const archive = readdirSync(folder).find((name) => name.startsWith("pre-restore-"));
    assert.ok(archive);
    const history = await (await fetch(url + "/api/backups")).json();
    const listed = execFileSync(process.execPath, ["dist/cli.js", "--url", url, "backup", "list", "--json"], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(listed).archives, history.archives);
    assert.deepEqual(history.archives.map((entry: { id: string }) => entry.id), [archive]);
    assert.ok(!history.backups.some((entry: { id: string }) => entry.id === archive));
    for (const suffix of suffixes) assert.equal(readFileSync(join(folder, archive, "budget.sqlite" + suffix), "utf8"), "original" + suffix);
    const budgets = await (await fetch(url + "/api/budgets")).json();
    assert.deepEqual(budgets.map((budget: { name: string }) => budget.name), action === "empty" ? [] : ["Saved"]);
  });
}

test("startup: retry cannot initialize a database that disappeared while waiting", async (t) => {
  const file = olderDatabase(t);
  const folder = file + ".copies";
  writeFileSync(folder, "blocked");
  writeFileSync(file + ".backups", "blocked");
  const { port } = await startServer(t, file, folder);
  const url = `http://127.0.0.1:${port}`;
  rmSync(file);
  rmSync(folder);
  assert.equal((await (await post(url + "/startup/retry")).json()).error?.code, "recovery");
  assert.equal(existsSync(file), false);
});

test("startup: failed preservation refuses Start empty and leaves all originals in place", async (t) => {
  const file = tempDatabase(t, "cannot-preserve");
  const folder = file + ".copies";
  for (const path of [file, file + "-wal", file + ".backups", folder]) writeFileSync(path, "original");
  const { port } = await startServer(t, file, folder);
  const url = `http://127.0.0.1:${port}`;
  const result = await post(url + "/startup/empty", { confirmation: "EMPTY" });
  assert.equal((await result.json()).error.code, "backup_failed");
  assert.equal((await (await fetch(url + "/health")).json()).status, "recovery");
  for (const path of [file, file + "-wal"]) assert.equal(readFileSync(path, "utf8"), "original");
});

test("startup: Recovery finds a fallback even when it is the only surviving backup", async (t) => {
  const file = olderDatabase(t);
  const folder = file + ".copies";
  writeFileSync(folder, "blocked");
  const first = await startServer(t, file, folder);
  first.child.kill("SIGTERM");
  await first.exited;
  rmSync(file);
  const { port } = await startServer(t, file, folder);
  const url = `http://127.0.0.1:${port}`;
  const [backup] = (await (await fetch(url + "/startup/backups")).json()).backups;
  assert.equal(backup.fallback, true);
  assert.equal((await post(url + "/startup/restore", { id: backup.id })).status, 200);
  assert.equal((await (await fetch(url + "/api/budgets")).json())[0].name, "Before");
});

test("startup: schema damage leaves SQLite sidecars untouched for Recovery", async (t) => {
  const file = tempDatabase(t, "schema-damage");
  openBucketeer(file).close();
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE assignments");
  db.close();
  writeFileSync(file + "-wal", "damaged WAL");
  writeFileSync(file + "-shm", "damaged SHM");
  const { port } = await startServer(t, file);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).status, "recovery");
  assert.equal(readFileSync(file + "-wal", "utf8"), "damaged WAL");
  assert.equal(readFileSync(file + "-shm", "utf8"), "damaged SHM");
});

test("startup: a CHECK violation after clean shutdown opens Recovery without changing the database", async (t) => {
  const file = tempDatabase(t, "check-damage");
  const core = openBucketeer(file);
  core.createBudget({ name: "Original" });
  core.close();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA ignore_check_constraints = ON; UPDATE budgets SET name = ''");
  db.close();
  assert.deepEqual(readdirSync(dirname(file)), ["budget.sqlite"]);
  const original = readFileSync(file);
  const { port } = await startServer(t, file);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).status, "recovery");
  assert.deepEqual(readFileSync(file), original);
});

test("restore replaces live triggers along with the data and reopens for writes", async (t) => {
  const file = tempDatabase(t, "replace");
  const { port } = await startServer(t, file);
  const url = `http://127.0.0.1:${port}/api`;
  await post(url + "/budgets", { name: "Saved" });
  const saved = await (await post(url + "/backups")).json();
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE live_only (id INTEGER); CREATE TRIGGER corrupt AFTER INSERT ON budgets BEGIN UPDATE budgets SET name = 'Wrong'; END");
  db.close();
  await post(url + "/budgets", { name: "Later" });
  assert.equal((await post(url + "/backups/" + saved.id + "/restore")).status, 200);
  assert.ok((await post(url + "/budgets", { name: "New" })).ok);
  const budgets = await (await fetch(url + "/budgets")).json();
  assert.deepEqual(budgets.map((budget: { name: string }) => budget.name), ["Saved", "New"]);
});

test("the restore marker survives ordinary restarts, including after a restore", async (t) => {
  const file = tempDatabase(t, "restore-marker");
  const start = async () => {
    const server = await startServer(t, file);
    const url = `http://127.0.0.1:${server.port}`;
    const marker = (await fetch(url + "/health")).headers.get("x-bucketeer-restore");
    assert.ok(marker);
    return { url, marker, stop: async () => { server.child.kill(); await server.exited; } };
  };
  const first = await start();
  await first.stop();
  const second = await start();
  assert.equal(second.marker, first.marker);
  const backup = await (await post(second.url + "/api/backups")).json();
  const restored = await post(second.url + "/api/backups/" + backup.id + "/restore");
  assert.equal(restored.status, 200);
  const changed = restored.headers.get("x-bucketeer-restore");
  assert.notEqual(changed, second.marker);
  await second.stop();
  const third = await start();
  assert.equal(third.marker, changed);
  const repeated = await post(third.url + "/api/backups/" + backup.id + "/restore");
  assert.equal(repeated.status, 200);
  assert.notEqual(repeated.headers.get("x-bucketeer-restore"), changed);
});

test("Recovery explains when a database needs a newer Bucketeer", async (t) => {
  const file = tempDatabase(t, "downgrade");
  openBucketeer(file).close();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=999");
  db.close();
  const { port } = await startServer(t, file);
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(health.status, "recovery");
  assert.match(health.reason, /newer.*Upgrade Bucketeer/);
});

test("the CLI can preview and restore from Recovery and retry a blocked upgrade", async (t) => {
  const file = tempDatabase(t, "cli-recovery");
  const core = openBucketeer(file);
  core.createBudget({ name: "Home" });
  const saved = core.takeBackup();
  core.close();
  rmSync(file);
  const cli = (port: number, ...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [resolve("dist/cli.js"), "--url", `http://127.0.0.1:${port}`, ...args, "--json"], { encoding: "utf8", stdio: "pipe" }));
  const { port } = await startServer(t, file);
  assert.equal(cli(port, "recovery", "list").backups[0].id, saved.id);
  assert.deepEqual(cli(port, "recovery", "preview", saved.id).budgets, ["Home"]);
  assert.throws(() => cli(port, "recovery", "empty"));
  assert.equal(cli(port, "recovery", "restore", saved.id).status, "ok");
  assert.equal(cli(port, "budget", "list")[0].name, "Home");
  const old = olderDatabase(t);
  const folder = old + ".copies";
  writeFileSync(folder, "blocked");
  writeFileSync(old + ".backups", "blocked");
  const upgrade = await startServer(t, old, folder);
  assert.throws(() => cli(upgrade.port, "upgrade", "without-backup"));
  rmSync(folder);
  assert.equal(cli(upgrade.port, "upgrade", "retry").status, "ok");
});

test("startup actions explain when the server is already running normally", async (t) => {
  const { port } = await startServer(t);
  const url = `http://127.0.0.1:${port}/startup`;
  for (const response of [await fetch(url + "/backups"), await post(url + "/retry"), await post(url + "/empty", { confirmation: "EMPTY" })]) {
    assert.equal(response.status, 409);
    assert.match((await response.json()).error.message, /running normally/);
  }
});

test("installing from a budget and month launches the same standalone app as installing from home", async (t) => {
  const { port } = await startServer(t);
  const origin = `http://127.0.0.1:${port}`;
  for (const path of ["/", "/budgets/household/buckets?month=2026-03"]) {
    const page = await fetch(origin + path);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store", "The page carries data, and a deployment shows on the next load.");
    assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /unsafe/);
    const html = await page.text();
    // Named by content, so a page only ever gets the files it was built with.
    const files = [...html.matchAll(/(?:src|rel="stylesheet" href)="(\/ui\/[^"]+)"/g)].map((match) => match[1]!);
    assert.deepEqual(files.map((file) => file.replace(/\.[0-9A-Z]{8}\./, ".")), ["/ui/styles.css", "/ui/main.js"]);
    for (const file of files) {
      const response = await fetch(origin + file);
      assert.match(response.headers.get("content-type") ?? "", /^text\/(css|javascript)/);
      assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal((await fetch(origin + file.replace(/\.[0-9A-Z]{8}\./, ".00000000."))).status, 404, "Another build's file is refused.");
    }
    const href = /<link rel="manifest" href="([^"]+)"/.exec(html)?.[1];
    assert.ok(href, "page links to its manifest");
    const response = await fetch(new URL(href, page.url));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^application\/manifest\+json/);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    const manifest = await response.json();
    assert.equal(manifest.name, "Bucketeer");
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.id, "/");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.theme_color, "#F2F6F8");
    assert.equal(manifest.background_color, "#F2F6F8");
  }
});

test("installation icons are revalidated PNGs at the advertised sizes", async (t) => {
  const { port } = await startServer(t);
  const page = await fetch(`http://127.0.0.1:${port}/settings`);
  const html = await page.text();
  assert.match(html, /<link rel="manifest" [^>]*crossorigin="use-credentials"/);
  const touch = /<link rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1];
  assert.ok(touch, "Apple Home Screen icon");
  const href = /<link rel="manifest" href="([^"]+)"/.exec(html)?.[1];
  assert.ok(href);
  const response = await fetch(new URL(href, page.url));
  const { icons } = await response.json();

  async function checkPng(url: URL, size: number) {
    const image = await fetch(url);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal(image.headers.get("cache-control"), "no-cache");
    const bytes = Buffer.from(await image.arrayBuffer());
    assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }

  await checkPng(new URL(touch, page.url), 180);
  for (const [size, purpose] of [[192, "any"], [512, "any"], [512, "maskable"]] as const) {
    const icon = icons.find((entry: { sizes: string; purpose?: string }) =>
      entry.sizes === `${size}x${size}` && (entry.purpose ?? "any") === purpose);
    assert.ok(icon, `${size}px ${purpose} icon`);
    assert.equal(icon.type, "image/png");
    await checkPng(new URL(icon.src, response.url), size);
  }
});
