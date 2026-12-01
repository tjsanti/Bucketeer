import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openBucketeer } from "../src/core/index.js";

async function startServer(t: TestContext, databasePath = ":memory:") {
  const child = spawn(process.execPath, [resolve("dist/server.js")], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", DATABASE_PATH: databasePath },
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
      const directory = mkdtempSync(join(tmpdir(), "bucketeer-shutdown-"));
      const databasePath = join(directory, "budget.sqlite");
      const { child, exited, port } = await startServer(t, databasePath);
      t.after(() => { rmSync(directory, { recursive: true, force: true }); });
      const socket = await openConnection(t, port);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      if (pending === "incomplete headers") socket.write("GET /health HTTP/1.1\r\nHost: localhost\r\n");
      if (pending === "incomplete body") {
        const continued = once(socket, "data");
        socket.write("POST /api/budgets HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 20\r\nExpect: 100-continue\r\n\r\n{");
        assert.match(String((await continued)[0]), /100 Continue/);
      }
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

  test(`${signal} lets an in-flight request finish and preserves its saved budget after restart`, { timeout: 9_000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "bucketeer-shutdown-save-"));
    const databasePath = join(directory, "budget.sqlite");
    const { child, exited, port } = await startServer(t, databasePath);
    t.after(() => { rmSync(directory, { recursive: true, force: true }); });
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
    const directory = mkdtempSync(join(tmpdir(), "bucketeer-shutdown-flush-"));
    t.after(() => { rmSync(directory, { recursive: true, force: true }); });
    const databasePath = join(directory, "budget.sqlite");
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
    small.write("GET /health HTTP/1.1\r\nHost: localhost\r\n");

    const endLarge = async () => {
      // The server writes and ends the whole response at once, so its first bytes mean it has ended; the rest backs up unread.
      const arrived = once(large, "readable", { signal: t.signal });
      large.write("\r\n");
      await arrived;
    };
    if (ended === "before") await endLarge();
    const started = performance.now();
    child.kill("SIGTERM");
    await waitForRefusal(t, port);
    if (ended === "after") await endLarge();
    const answered = once(small, "data", { signal: t.signal });
    small.write("\r\n");
    assert.match(String((await answered)[0]), /^HTTP\/1\.1 200/);

    const chunks: Buffer[] = [];
    for await (const chunk of large) chunks.push(chunk as Buffer);
    const received = Buffer.concat(chunks).toString("utf8");
    assert.match(received, /^HTTP\/1\.1 200/);
    assert.ok(received.includes("Budget 19999"), `Response was cut off after ${received.length} bytes`);
    assert.ok(received.endsWith("\r\n0\r\n\r\n"), `Response was cut off after ${received.length} bytes`);
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - started < 4_000, "Shutdown waited for the deadline after the response flushed");
  });
}
