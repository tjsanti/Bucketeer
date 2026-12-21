import assert from "node:assert/strict";
import { test } from "node:test";
import { novemberClock, startCli } from "./cli-harness.js";

test("CLI tx add --transfer moves money between accounts and prints Transfer → the other account", async (t) => {
  const { core, cli } = await startCli(t, { clock: novemberClock });
  const budget = core.createBudget({ name: "Household" });
  const checking = core.createAccount(budget.id, { name: "Checking", type: "checking", startingBalance: 100_000, startingDate: "2026-11-01" });
  const visa = core.createAccount(budget.id, { name: "Visa", type: "credit-card", startingBalance: -41_209, startingDate: "2026-11-01" });

  const added = await cli("tx", "add", "--account", checking.id, "--amount", "-412.09", "--transfer", visa.id, "--date", "2026-11-18", "--payee", "Visa payment");
  assert.equal(added.code, 0, added.stderr);
  const [id, ...rest] = added.stdout.split("\t");
  assert.deepEqual(rest, ["2026-11-18", "Visa payment", "Transfer → Visa", "−412.09", "587.91", "uncleared"]);
  assert.equal(core.openAccount(visa.id).balance, 0);
  assert.equal(core.readyToAssign(budget.id), 58_791);

  const otherSide = core.listTransactions(visa.id).transactions[0]!;
  assert.deepEqual(await cli("tx", "list", "--account", visa.id), { code: 0, stderr: "", stdout: `${otherSide.id}\t2026-11-18\t\tTransfer → Checking\t412.09\t0.00\tuncleared` });

  const json = JSON.parse((await cli("tx", "edit", otherSide.id, "--amount", "400", "--json")).stdout);
  assert.equal(json.amount, 40_000);
  assert.equal(core.openTransaction(id!).amount, -40_000);

  const twice = await cli("tx", "add", "--account", checking.id, "--amount", "-1", "--transfer", visa.id, "--income", "--json");
  assert.equal(JSON.parse(twice.stdout).error.code, "usage");
  const self = await cli("tx", "add", "--account", checking.id, "--amount", "-1", "--transfer", checking.id, "--json");
  assert.equal(JSON.parse(self.stdout).error.code, "invalid_input");

  assert.equal((await cli("tx", "delete", otherSide.id)).code, 0);
  assert.deepEqual([core.listTransactions(checking.id).transactions.length, core.openAccount(visa.id).balance], [0, -41_209]);
});
