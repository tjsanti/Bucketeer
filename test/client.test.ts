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
