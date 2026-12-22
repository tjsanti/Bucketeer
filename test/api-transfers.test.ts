import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApi } from "../src/api.js";
import { createClient } from "../src/client.js";
import { openBucketeer } from "../src/core/index.js";

test("HTTP takes transfers and lists the budget's recent activity, honouring its limit", async () => {
  const core = openBucketeer(":memory:", { now: () => new Date("2026-11-20T12:00:00.000Z"), timeZone: "UTC" });
  const server = createApi(core);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const client = createClient(url);
  try {
    const budget = core.createBudget({ name: "Household" });
    const checking = core.createAccount(budget.id, { name: "Checking", type: "checking", startingBalance: 100_000, startingDate: "2026-11-01" });
    const visa = core.createAccount(budget.id, { name: "Visa", type: "credit-card", startingBalance: -41_209, startingDate: "2026-11-01" });
    const payment = await client.addTransaction(checking.id, { date: "2026-11-12", amount: -41_209, category: { kind: "transfer", accountId: visa.id } });
    assert.equal((await client.openAccount(visa.id)).balance, 0);
    for (let day = 13; day <= 15; day++) await client.addTransaction(checking.id, { date: `2026-11-${day}`, amount: 100, category: { kind: "income" } });

    const all = await client.recentTransactions(budget.id, 10);
    assert.equal(all.length, 4);
    assert.deepEqual(all.at(-1), payment);
    assert.deepEqual((await client.recentTransactions(budget.id, 2)).map((row) => row.date), ["2026-11-15", "2026-11-14"]);
    // Without a limit, the ten newest.
    const plain = await fetch(`${url}/api/budgets/${budget.id}/transactions`);
    assert.equal((await plain.json()).length, 4);

    await assert.rejects(client.recentTransactions(budget.id, 0), { code: "invalid_input" });
    const bad = await fetch(`${url}/api/budgets/${budget.id}/transactions?limit=lots`);
    assert.equal(bad.status, 400);
    await assert.rejects(client.recentTransactions("missing", 5), { code: "not_found" });
    await assert.rejects(client.addTransaction(checking.id, { amount: -100, category: { kind: "transfer", accountId: checking.id } }), { code: "invalid_input" });
    await client.deleteTransaction(payment.id);
    assert.equal((await client.openAccount(visa.id)).balance, -41_209);
    const restored = await fetch(`${url}/api/accounts/${checking.id}/transactions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        amount: -41_209, category: { kind: "transfer", accountId: visa.id },
        restorePartner: { cleared: true, payee: "Card payment", memo: "November" },
      }),
    });
    assert.equal(restored.status, 201);
    assert.equal(restored.headers.get("location"), `/api/transactions/${(await restored.json()).id}`);
    assert.equal((await client.openAccount(visa.id)).clearedBalance, 0);
  } finally {
    server.close();
    core.close();
  }
});

test("HTTP checks the preview and Undo against both sides and rechecks closed accounts", async () => {
  const core = openBucketeer(":memory:", { now: () => new Date("2026-11-20T12:00:00Z"), timeZone: "UTC" });
  const server = createApi(core);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = createClient(`http://127.0.0.1:${address.port}`);
  const month = "2026-11";
  try {
    const budget = core.createBudget({ name: "Household" });
    const account = (name: string) => core.createAccount(budget.id, { name, type: "checking", startingBalance: 0, startingDate: "2026-11-01" });
    const from = account("Checking");
    const to = account("Savings");
    const sent = await client.addTransaction(from.id, { amount: -500, category: { kind: "transfer", accountId: to.id } }, month);
    const other = () => core.listTransactions(to.id).transactions[0]!;
    const edit = { amount: -600 };
    const preview = await client.previewTransaction(sent.id, edit);
    await client.editTransaction(other().id, { cleared: true, payee: "Bank" });
    const conflict = { code: "transaction_changed" };
    await assert.rejects(client.editTransaction(sent.id, edit, month, preview.version), conflict);
    const deletion = await client.previewTransaction(sent.id, null);
    assert.ok(deletion.confirmCleared);
    await client.editTransaction(sent.id, { memo: "Updated" });
    await assert.rejects(client.deleteTransaction(sent.id, month, deletion.version), conflict);
    assert.equal(other().amount, 500);
    const fresh = await client.previewTransaction(sent.id, edit);
    const saved = (await client.editTransaction(sent.id, edit, month, fresh.version)).snapshot!;
    await client.editTransaction(other().id, { memo: "New" });
    await assert.rejects(client.editTransaction(sent.id, saved.inverse!, month, saved.version), conflict);
    assert.deepEqual([other().amount, other().memo], [600, "New"]);
    const removed = await client.deleteTransaction(sent.id, month, (await client.previewTransaction(sent.id, null)).version);
    core.closeAccount(to.id);
    await assert.rejects(client.undoDeletion(removed!.deletionId, month), { code: "account_closed" });
    assert.deepEqual(core.listTransactions(from.id).transactions, []);
    core.reopenAccount(to.id);
    const back = await client.undoDeletion(removed!.deletionId, month);
    assert.deepEqual([back.memo, other().payee, other().memo, other().cleared], ["Updated", "Bank", "New", true]);
    await assert.rejects(client.undoDeletion(removed!.deletionId, month), conflict);
  } finally {
    server.close();
    core.close();
  }
});
