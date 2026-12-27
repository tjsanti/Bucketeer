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
