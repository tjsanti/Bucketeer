import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../src/client.js";

for (const [status, body, expected] of [
  [502, { error: { code: "bad_gateway", message: "Bad gateway" } }, "unreachable"],
  [503, { error: { message: "Service unavailable" } }, "unreachable"],
  [504, { message: "Gateway timeout" }, "unreachable"],
  [503, { error: { code: "recovery", message: "Restore a backup" } }, "recovery"],
  [503, { error: { code: "upgrade_waiting", message: "Upgrade required" } }, "upgrade_waiting"],
] as const) {
  test(`the client reports HTTP ${status} as ${expected}`, async t => {
    t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(body, { status })));
    const disconnect = t.mock.fn();
    const client = createClient("https://example.test", undefined, disconnect);
    await assert.rejects(client.listBudgets(), { code: expected });
    assert.equal(disconnect.mock.callCount(), expected === "unreachable" ? 1 : 0);
  });
}

test("an answer whose body arrives after a restore is refused", async t => {
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      finish = () => { stream.enqueue(new TextEncoder().encode("[]")); stream.close(); };
    },
  });
  const answers = [
    new Response(body, { headers: { "x-bucketeer-restore": "restore-1" } }),
    Response.json({}, { headers: { "x-bucketeer-restore": "restore-2" } }),
  ];
  t.mock.method(globalThis, "fetch", () => Promise.resolve(answers.shift()));
  const client = createClient("https://example.test", undefined, undefined, "restore-1");
  const slow = assert.rejects(client.listBudgets(), { code: "restore_conflict" });
  await new Promise(resolve => setImmediate(resolve));
  await client.restoreBackup("copy");
  finish();
  await slow;
});

test("a save whose second read fails after a restore is refused", async t => {
  const page = (marker: string) => Response.json({ page: null }, { headers: { "x-bucketeer-restore": marker } });
  let answerFirst!: (answer: Response) => void, failRead!: (error: Error) => void;
  const answers = [
    new Promise<Response>(resolve => { answerFirst = resolve; }),
    Promise.resolve(page("restore-1")),
    new Promise<Response>((_, reject) => { failRead = reject; }),
    Promise.resolve(page("restore-2")),
  ];
  t.mock.method(globalThis, "fetch", () => answers.shift());
  const client = createClient("https://example.test", undefined, undefined, "restore-1");
  const updates = client.bucketUpdates("/budgets/1/buckets");
  const slow = assert.rejects(updates.archiveBucket("1"), { code: "restore_conflict" });
  await updates.archiveBucket("2");
  answerFirst(page("restore-1"));
  await new Promise(resolve => setImmediate(resolve));
  await client.backupUpdates.restoreBackup("copy");
  failRead(new Error("offline"));
  await slow;
  assert.equal(answers.length, 0);
});

test("a page read while a save is on its way is not kept", async t => {
  let answerSave!: (answer: Response) => void;
  const save = new Promise<Response>(resolve => { answerSave = resolve; });
  t.mock.method(globalThis, "fetch", (_url: URL, init: RequestInit) => init.method ? save : Promise.resolve(Response.json({ kind: "buckets" })));
  const client = createClient("https://example.test");
  const path = "/budgets/1/buckets";
  const page = await client.page(path);
  assert.equal(client.keptPage(path), page);
  const saving = client.archiveBucket("1");
  assert.equal(client.keptPage(path), undefined, "Sending a save discards the pages read before it.");
  await client.page(path);
  answerSave(Response.json({}));
  await saving;
  assert.equal(client.keptPage(path), undefined, "So does its answer, for pages read meanwhile.");
  assert.equal(client.written(), 1);

  const again = await client.page(path);
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json({ confirmCleared: true })));
  await client.previewTransaction("1", null);
  assert.equal(client.keptPage(path), again, "A preview saves nothing.");
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json({ error: { code: "name_taken", message: "Taken" } }, { status: 409 })));
  await assert.rejects(client.archiveBucket("1"), { code: "name_taken" });
  assert.equal(client.written(), 1, "Nor does a refused save.");
});

test("of two reads of a page the one asked for last is kept, and an abandoned one fails quietly", async t => {
  const answers: { resolve: (answer: Response) => void; reject: (error: Error) => void }[] = [];
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve, reject) => answers.push({ resolve, reject })));
  const disconnect = t.mock.fn();
  const client = createClient("https://example.test", undefined, disconnect);
  const path = "/budgets/1/accounts";
  const older = client.page(path), newer = client.page(path);
  answers[1]!.resolve(Response.json({ kind: "accounts" }));
  const page = await newer;
  answers[0]!.resolve(Response.json({ kind: "accounts" }));
  await older;
  assert.equal(client.keptPage(path), page);

  let left = false;
  const abandoned = assert.rejects(client.page(path, () => left), { code: "unreachable" });
  left = true;
  answers[2]!.reject(new Error("offline"));
  await abandoned;
  assert.equal(disconnect.mock.callCount(), 0);
});

test("a save's page is read again when a transaction landed meanwhile, and a write whose answer is cut off reports the connection", async t => {
  let answerRename!: (answer: Response) => void;
  const rename = new Promise<Response>(resolve => { answerRename = resolve; });
  const reads: string[] = [];
  let edit = "{}";
  t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
    if (url.pathname.startsWith("/api/accounts/")) return rename;
    if (init.method) return Promise.resolve(new Response(edit));
    reads.push(url.pathname);
    return Promise.resolve(Response.json("fresh"));
  });
  const disconnect = t.mock.fn();
  const client = createClient("https://example.test", undefined, disconnect);
  const renaming = client.accountUpdates("/budgets/1/accounts").editAccount("1", { name: "Everyday" });
  await client.editTransaction("1", { amount: 1 });
  answerRename(Response.json({ page: "old" }));
  assert.equal((await renaming).page, "fresh");
  assert.deepEqual(reads, ["/api/page/budgets/1/accounts"]);

  assert.equal(disconnect.mock.callCount(), 0);
  edit = "{";
  await assert.rejects(client.editTransaction("1", { amount: 1 }), { code: "invalid_response" });
  assert.equal(disconnect.mock.callCount(), 1);
});
