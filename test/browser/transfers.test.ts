import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { eventually, noHorizontalScroll, openApp, ready, seedBudget } from "./harness.js";

const MINUS = "−";
const compact = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
const cells = async (row: Locator) => (await row.locator("[role=cell]").allInnerTexts()).map(compact);

async function api(url: string, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${url}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  assert.ok(response.ok, await response.clone().text());
  return response.status === 204 ? undefined : response.json();
}

/** Checking at 1,000.00, Visa at −412.09 and Savings at 0, with an Everyday group holding Groceries. */
async function household(url: string) {
  const budgetId = await seedBudget(url, "Household");
  const checking = await api(url, "POST", `/api/budgets/${budgetId}/accounts`, { name: "Checking", type: "checking", startingBalance: 100_000, startingDate: "2026-11-01" });
  const savings = await api(url, "POST", `/api/budgets/${budgetId}/accounts`, { name: "Savings", type: "savings", startingBalance: 0, startingDate: "2026-11-01" });
  const visa = await api(url, "POST", `/api/budgets/${budgetId}/accounts`, { name: "Visa", type: "credit-card", startingBalance: -41_209, startingDate: "2026-11-01" });
  const everyday = await api(url, "POST", `/api/budgets/${budgetId}/groups`, { name: "Everyday" });
  const groceries = await api(url, "POST", `/api/budgets/${budgetId}/buckets`, { name: "Groceries", groupId: everyday.id, type: "plain", colour: "green" });
  return { budgetId, checking, savings, visa, groceries };
}

test("desktop: a transfer from the picker previews the other balance, and Recent activity shows it once", { timeout: 60_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking, groceries } = await household(app.url);
  await api(app.url, "POST", `/api/accounts/${checking.id}/transactions`, { payee: "Corner Shop", amount: -2_500, category: { kind: "bucket", bucketId: groceries.id } });
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);

  const entry = page.locator("form.entry");
  const category = entry.getByRole("combobox", { name: "Category" });
  const amount = entry.getByLabel(/^Amount/);
  await category.click();
  const list = page.getByRole("listbox", { name: "Categories" });
  await list.waitFor();
  // Transfer accounts come last; from Checking, the card is first. This account is never offered.
  assert.deepEqual((await list.locator(".og, .opt").evaluateAll((nodes) => nodes.map((node) => node.classList.contains("og") ? node.textContent : (node as HTMLElement).innerText))).map(compact),
    ["Income", "Split", "Everyday", `Groceries ${MINUS}25.00`, "Transfer", `Visa ${MINUS}412.09`, "Savings 0.00"]);
  await category.fill("vis");
  await category.press("Enter");
  assert.equal(await category.inputValue(), "Transfer · Visa");

  const preview = entry.locator(".xfer-prev");
  await amount.fill("412.09");
  assert.equal(compact(await preview.innerText()), `Visa ${MINUS}412.09 → 0.00`);
  await amount.press("Enter");

  const rows = page.locator(".rrow");
  await rows.filter({ hasText: "To Visa" }).waitFor();
  assert.deepEqual((await cells(rows.first())).slice(3, 6), ["To Visa", "", `${MINUS}412.09`]);
  assert.equal(await preview.isHidden(), true);
  const sideVisa = page.locator("#side-accounts li.row", { hasText: "Visa" });
  assert.equal(compact(await sideVisa.innerText()), "Visa 0.00");

  // The other side shows in Visa's register.
  await sideVisa.getByRole("link").click();
  await ready(page);
  assert.deepEqual((await cells(page.locator(".rrow").first())).slice(3, 7), ["From Checking", "", "412.09", "0.00"]);

  // Recent activity on the Accounts overview: the transfer once, unsigned, with the path in the Account column.
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  const recent = page.getByRole("table", { name: "Recent activity" });
  const recentRows = recent.locator(".arow");
  assert.equal(await recentRows.count(), 2);
  assert.deepEqual((await cells(recentRows.first())).slice(1), ["", "Transfer", "Checking → Visa", "412.09"]);
  assert.deepEqual((await cells(recentRows.nth(1))).slice(1), ["Corner Shop", "Groceries", "Checking", `${MINUS}25.00`]);
  assert.equal(await recent.getByRole("link", { name: /View all/ }).count(), 0);

  // And on the Buckets page, without an Account column.
  await page.goto(`${app.url}/budgets/${budgetId}/buckets`);
  await ready(page);
  const bucketRecent = page.getByRole("table", { name: "Recent activity" }).locator(".arow");
  assert.equal(await bucketRecent.count(), 2);
  assert.deepEqual((await cells(bucketRecent.first())).slice(1), ["", "Transfer · Checking → Visa", "412.09"]);

  assert.equal(await noHorizontalScroll(page), true);
  assert.deepEqual(app.pageErrors, []);
  assert.deepEqual(app.foreignRequests, []);
});

test("undoing a transfer's delete restores the other side's own payee and memo and both cleared states", { timeout: 60_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking, savings } = await household(app.url);
  const sent = await api(app.url, "POST", `/api/accounts/${checking.id}/transactions`, { cleared: false, payee: "Rainy day", memo: "November", amount: -5_000, category: { kind: "transfer", accountId: savings.id } });
  const sideOf = async () => ((await api(app.url, "GET", `/api/accounts/${savings.id}/transactions`)).transactions as any[])[0];
  await api(app.url, "PATCH", `/api/transactions/${(await sideOf()).id}`, { cleared: true, payee: "From checking", memo: "Emergency fund" });
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);

  await page.locator(".rrow", { hasText: "Rainy day" }).click();
  await api(app.url, "PATCH", `/api/transactions/${sent.id}`, { cleared: true });
  const editor = page.locator("form.edit");
  page.once("dialog", (dialog) => dialog.accept());
  await editor.getByRole("button", { name: "Delete" }).click();
  await editor.waitFor({ state: "detached" });
  assert.equal(await sideOf(), undefined);
  const snack = page.locator("#snack");
  await snack.getByRole("button", { name: "Undo" }).click();
  await page.locator(".rrow", { hasText: "Rainy day" }).waitFor();

  const back = ((await api(app.url, "GET", `/api/accounts/${checking.id}/transactions`)).transactions as any[])[0];
  assert.deepEqual([back.payee, back.memo, back.amount], ["Rainy day", "November", -5_000]);
  assert.notEqual(back.id, sent.id);
  const other = await sideOf();
  assert.deepEqual([back.cleared, other.cleared], [true, true]);
  assert.deepEqual([other.payee, other.memo, other.amount, other.category.transferId], ["From checking", "Emergency fund", 5_000, back.category.transferId]);
  assert.deepEqual(app.pageErrors, []);
});

test("phone: Recent activity fits 390px and the sheet's transfer shows its preview", { timeout: 60_000 }, async (t) => {
  const app = await openApp(t, { width: 390, height: 844, touch: true });
  const { page } = app;
  const { budgetId, checking, savings } = await household(app.url);
  await api(app.url, "POST", `/api/accounts/${checking.id}/transactions`, { amount: -5_000, memo: "Rainy day", category: { kind: "transfer", accountId: savings.id } });
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  const row = page.getByRole("table", { name: "Recent activity" }).locator(".arow");
  assert.equal(await row.count(), 1);
  assert.match(compact(await row.innerText()), /Transfer.*Checking → Savings.*50\.00/);
  assert.equal(await noHorizontalScroll(page), true);

  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.locator(".rrow").first().click();
  const sheet = page.locator("dialog.tx-sheet");
  await sheet.waitFor();
  assert.equal(await sheet.getByRole("combobox", { name: "Category" }).inputValue(), "Transfer · Savings");
  // Editing keeps the other side's current figure as the starting point.
  assert.equal(compact(await sheet.locator(".xfer-prev").innerText()), "Savings 0.00 → 50.00");
  await sheet.getByLabel("Amount").fill("60");
  assert.equal(compact(await sheet.locator(".xfer-prev").innerText()), "Savings 0.00 → 60.00");
  assert.equal(await noHorizontalScroll(page), true);
  assert.deepEqual(app.pageErrors, []);
});

test("a transfer cleared only in Checking asks from either register", async (t) => {
  const { page, url } = await openApp(t);
  const { budgetId, checking, savings } = await household(url);
  await api(url, "POST", `/api/accounts/${checking.id}/transactions`, {
    amount: -5000, cleared: true, category: { kind: "transfer", accountId: savings.id },
  });
  const messages: string[] = [];
  page.on("dialog", async (dialog) => {
    messages.push(dialog.message());
    await dialog.dismiss();
  });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const date = yesterday.toLocaleDateString("sv-SE");
  for (const account of [savings, checking]) {
    await page.goto(`${url}/budgets/${budgetId}/accounts/${account.id}`);
    await ready(page);
    await page.locator(".rrow").click();
    const editor = page.locator("form.edit");
    const amount = editor.getByLabel("Amount");
    await amount.fill("75");
    const save = editor.getByRole("button", { name: "Save" });
    const warning = "This is cleared. Changing it changes your Cleared balance.";
    await save.click();
    await eventually(() => assert.deepEqual(messages, [warning]));
    await amount.fill("50");
    await editor.getByLabel("Date").fill(date);
    await save.click();
    await eventually(() => assert.deepEqual(messages, [warning, warning]));
    await editor.getByRole("button", { name: "Delete" }).click();
    await eventually(() => assert.deepEqual(messages, [warning, warning, warning]));
    messages.length = 0;
  }
});

for (const transfer of [false, true]) {
  test(`Undo checks current cleared state for a ${transfer ? "transfer" : "regular transaction"} after add and edit`, async (t) => {
    const { page, url } = await openApp(t);
    const { budgetId, checking, savings } = await household(url);
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    const entry = page.locator("form.entry");
    const category = entry.getByLabel("Category");
    await category.fill(transfer ? "Sav" : "Inc");
    await category.press("Enter");
    await entry.getByLabel("Amount").fill("10");
    await entry.getByLabel("Amount").press("Enter");
    const undo = page.locator("#snack").getByRole("button", { name: "Undo" });
    await undo.waitFor();
    const side = transfer ? savings : checking;
    const current = async () => (await api(url, "GET", `/api/accounts/${side.id}/transactions`)).transactions[0];
    await api(url, "PATCH", `/api/transactions/${(await current()).id}`, { cleared: true });
    const messages: string[] = [];
    const warning = "This is cleared. Changing it changes your Cleared balance.";
    let accept = false;
    page.on("dialog", async dialog => {
      messages.push(dialog.message());
      if (accept) await dialog.accept();
      else await dialog.dismiss();
    });
    await undo.click();
    await eventually(() => assert.deepEqual(messages, [warning]));
    await eventually(async () => assert.equal(await undo.isVisible(), true));
    messages.length = 0;
    assert.equal((await current()).amount, 1000);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const date = yesterday.toLocaleDateString("sv-SE");
    for (const [field, value] of [["Amount", "20"], ["Date", date]] as const) {
      await page.locator(".rrow").click();
      const editor = page.locator("form.edit");
      await editor.getByLabel(field).fill(value);
      accept = true;
      await editor.getByRole("button", { name: "Save" }).click();
      await editor.waitFor({ state: "detached" });
      await undo.waitFor();
      assert.deepEqual(messages.splice(0), [warning]);
      // A subsequent change means the earlier confirmation no longer covers Undo.
      await api(url, "PATCH", `/api/transactions/${(await current()).id}`, { memo: field });
      accept = false;
      await undo.click();
      await eventually(() => assert.deepEqual(messages, [warning]));
      messages.length = 0;
      const saved = await current();
      assert.equal(saved.amount, 2000);
      if (field === "Date") assert.equal(saved.date, date);
    }
  });
}

for (const target of ["Visa", "Groceries"]) {
  test(`moving a cleared partner to ${target} asks first and Undo restores its details`, async (t) => {
    const { page, url } = await openApp(t);
    const { budgetId, checking, savings, visa } = await household(url);
    await api(url, "POST", `/api/accounts/${checking.id}/transactions`, {
      amount: -5000, cleared: true, category: { kind: "transfer", accountId: savings.id },
    });
    const other = async (id: string) => (await api(url, "GET", `/api/accounts/${id}/transactions`)).transactions[0];
    await api(url, "PATCH", `/api/transactions/${(await other(savings.id)).id}`, { cleared: true, payee: "Other bank", memo: "Paid" });
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    const messages: string[] = [];
    page.on("dialog", async dialog => {
      messages.push(dialog.message());
      if (messages.length === 1) await dialog.dismiss();
      else await dialog.accept();
    });
    await page.locator(".rrow").click();
    const editor = page.locator("form.edit");
    const category = editor.getByLabel("Category");
    await category.fill(target);
    await category.press("Enter");
    await editor.getByRole("button", { name: "Save" }).click();
    await eventually(() => assert.equal(messages.length, 1));
    assert.equal((await other(savings.id)).cleared, true);
    await editor.getByRole("button", { name: "Save" }).click();
    await page.locator(".rrow", { hasText: target }).waitFor();
    assert.equal(messages.length, 2);
    assert.equal((await other(checking.id)).cleared, true);
    if (target === "Visa") assert.equal((await other(visa.id)).cleared, false);
    await page.locator("#snack").getByRole("button", { name: "Undo" }).click();
    await page.locator(".rrow", { hasText: "To Savings" }).waitFor();
    const restored = await other(savings.id);
    assert.deepEqual([restored.cleared, restored.payee, restored.memo], [true, "Other bank", "Paid"]);
    assert.equal(messages.length, 2);
  });
}
