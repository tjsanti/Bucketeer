import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Locator } from "playwright-core";
import { assertFullText } from "./text-layout.js";
import { confirmations, warning, eventually, failRefresh, noHorizontalScroll, openApp, ready, seedBudget } from "./harness.js";

const MINUS = "−";
const over = { light: "rgb(179, 36, 59)", dark: "rgb(255, 150, 164)" }; // --over

const compact = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
const colorOf = (locator: Locator) => locator.evaluate((node) => getComputedStyle(node).color);

/** A date in the browser's zone, which the test machine shares with the server, `daysAgo` before today. */
function localDate(daysAgo = 0): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
}
const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const today = () => iso(localDate());
const todayLabel = () => localDate().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
// Up to six days back stays inside this month, which the register shows, and sorts no later than today.
const back = Math.min(6, new Date().getDate() - 1);
const earlier = iso(localDate(back));
const earlierLabel = localDate(back).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toLocaleDateString("en-US", { month: "short", day: "numeric" });

async function post(url: string, path: string, body: unknown): Promise<{ id: string }> {
  const response = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as { id: string };
}

async function household(url: string) {
  const budgetId = await seedBudget(url, "Household");
  const checking = await post(url, `/api/budgets/${budgetId}/accounts`, { name: "Checking", type: "checking", startingBalance: 100_000, startingDate: "2026-11-01" });
  const visa = await post(url, `/api/budgets/${budgetId}/accounts`, { name: "Visa", type: "credit-card", startingBalance: -41_209, startingDate: "2026-11-01" });
  return { budgetId, checking, visa };
}

test("income entered in the register updates the register and the account balance", { timeout: 60_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);

  // The sidebar and the overview link to each account's register.
  await page.locator("#side-list").getByRole("link", { name: "Checking" }).click();
  await ready(page);
  assert.equal(new URL(page.url()).pathname, `/budgets/${budgetId}/accounts/${checking.id}`);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Checking");
  assert.equal(await page.locator("#nav-accounts").getAttribute("aria-current"), "page");
  assert.equal(await page.title(), "Checking · Household · Bucketeer");
  assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), "Balance $1,000.00");

  const register = page.getByRole("table", { name: "Checking register" });
  assert.deepEqual((await register.getByRole("columnheader").allInnerTexts()).map(compact), ["Cleared", "Date", "Payee", "Category", "Memo", "Amount", "Balance"]);
  assert.equal(await register.locator(".rrow").count(), 0);
  assert.equal(compact(await register.locator(".reg-end").innerText()), `Balance before ${monthStart} 1,000.00`);

  // The entry row is always ready: date defaults to today; Income is picked from the category list.
  const entry = page.locator("form.entry");
  const date = entry.getByLabel("Date");
  const payee = entry.getByLabel("Payee");
  const memo = entry.getByLabel("Memo");
  const amount = entry.getByLabel("Amount");
  const category = entry.getByRole("combobox", { name: "Category" });
  assert.equal(await date.inputValue(), today());
  assert.equal(await category.inputValue(), "");
  assert.equal(await amount.getAttribute("aria-label"), "Amount, money out");
  const pickIncome = async () => {
    await category.fill("Inc");
    await category.press("Enter");
  };
  await pickIncome();
  assert.equal(await entry.locator("button.sign").textContent(), "+");
  assert.equal(await amount.getAttribute("aria-label"), "Amount, money in");

  await entry.getByRole("checkbox", { name: "Cleared" }).check();
  await date.fill(earlier);
  await payee.fill("Acme Payroll");
  await memo.fill("November");
  await amount.fill("2,000");
  await amount.press("Enter");
  const rows = register.locator(".rrow");
  await rows.first().waitFor();
  const cells = async (row: Locator) => (await row.locator("[role=cell]").allInnerTexts()).map(compact);
  assert.deepEqual(await cells(rows.first()), ["", earlierLabel, "Acme Payroll", "Income", "November", "2,000.00", "3,000.00"]);
  assert.equal(await rows.first().getByRole("checkbox", { name: "Cleared" }).isChecked(), true);
  // Enter saved and readied the next row: same date, cleared fields, focus back at the start.
  assert.deepEqual([await date.inputValue(), await payee.inputValue(), await memo.inputValue(), await amount.inputValue()], [earlier, "", "", ""]);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Payee");
  assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), "Balance $3,000.00");
  assert.equal(compact(await page.locator("#side-list li.row").first().innerText()), "Checking 3,000.00");

  // A second entry lands newest first with its running balance; typing in Payee then Enter also saves.
  await pickIncome();
  await amount.fill("50");
  await date.fill(today());
  await payee.fill("Refund");
  await payee.press("Enter");
  await rows.nth(1).waitFor();
  assert.deepEqual((await cells(rows.first())).slice(2), ["Refund", "Income", "", "50.00", "3,050.00"]);
  assert.deepEqual((await cells(rows.nth(1))).slice(5), ["2,000.00", "3,000.00"]);

  // Problems keep the draft and use neutral ink; Escape cancels the draft.
  await payee.fill("Mystery");
  await pickIncome();
  await amount.fill("-5");
  await amount.press("Enter");
  const note = page.locator(".page > .note");
  await note.filter({ hasText: "Income must be more than 0.00." }).waitFor();
  assert.notEqual(await colorOf(note), over.light);
  assert.equal(await payee.inputValue(), "Mystery");
  assert.equal(await rows.count(), 2);
  await amount.fill("");
  await amount.press("Enter");
  await note.filter({ hasText: "Enter an amount" }).waitFor();
  await payee.press("Escape");
  assert.deepEqual([await payee.inputValue(), await amount.inputValue(), await date.inputValue()], ["", "", today()]);
  assert.equal(compact(await note.innerText()), "");
  assert.deepEqual(app.pageErrors, []);
  assert.deepEqual(app.foreignRequests, []);
});

test("a transaction that saved says so when the register cannot re-read or draw it, and the register keeps working", { timeout: 60_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let reply: "server" | "down" | "undrawable" = "server";
  await page.route("**/api/page/**", async (route) => {
    if (reply === "down") await route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Down." } } });
    else if (reply === "undrawable") await route.fulfill({ status: 200, json: {} });
    else await route.continue();
  });
  const entry = page.locator("form.entry");
  const enter = async (payee: string) => {
    await entry.getByRole("combobox", { name: "Category" }).fill("Inc");
    await entry.getByRole("combobox", { name: "Category" }).press("Enter");
    await entry.getByLabel("Payee").fill(payee);
    await entry.getByLabel("Amount").fill("10");
    await entry.getByLabel("Amount").press("Enter");
  };
  const note = page.locator(".page > .note");
  const savedNote = "Your change was saved, but the register could not refresh. Retrying automatically.";
  const rows = page.getByRole("table", { name: "Checking register" }).locator(".rrow");
  const stored = async () => {
    const month = (await (await fetch(`${app.url}/api/accounts/${checking.id}/months/${today().slice(0, 7)}`)).json()) as { transactions: { payee: string }[] };
    return month.transactions.map((transaction) => transaction.payee).sort();
  };

  await enter("Acme");
  await rows.first().waitFor();

  // The register can't be re-read: the note says the transaction saved. That isn't a bug, so nothing is logged.
  reply = "down";
  await enter("Bolt");
  await note.filter({ hasText: savedNote }).waitFor();
  assert.deepEqual(app.pageErrors, []);

  // What was read can't be drawn: the same note, and the bug is logged.
  reply = "undrawable";
  await enter("Cog");
  await eventually(() => assert.equal(app.pageErrors.length, 1));
  assert.equal(compact(await note.innerText()), savedNote);
  assert.match(app.pageErrors[0]!, /^console\.error: /);
  assert.deepEqual(await stored(), ["Acme", "Bolt", "Cog"], "Each transaction saved once.");

  // The register still works from what it shows: a row opens for editing and closes.
  await rows.first().click();
  await page.keyboard.press("Escape");
  assert.equal(await note.textContent(), "");
  reply = "server";
  await enter("Dee");
  await eventually(async () => assert.equal(await rows.count(), 4));
  assert.equal(app.pageErrors.length, 1, "Nothing else went wrong.");
});

test("the overview's account names open their registers, and an unknown account says so", { timeout: 45_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, visa } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  await page.getByRole("table", { name: "Accounts" }).getByRole("link", { name: "Visa" }).click();
  await ready(page);
  assert.equal(new URL(page.url()).pathname, `/budgets/${budgetId}/accounts/${visa.id}`);
  // A card's debt is neutral ink, never red.
  assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), `Balance ${MINUS}$412.09`);
  await page.goBack();
  await ready(page);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Accounts");
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/missing`);
  await ready(page);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Account not found");
  assert.deepEqual(app.pageErrors, []);
});

for (const scheme of ["light", "dark"] as const) {
  test(`the register at 390px in the ${scheme} theme: no horizontal scroll, two-line rows`, { timeout: 45_000 }, async (t) => {
    const app = await openApp(t, { colorScheme: scheme, width: 390, height: 844 });
    const { page } = app;
    const { budgetId, checking } = await household(app.url);
    await post(app.url, `/api/accounts/${checking.id}/transactions`, {
      date: earlier, payee: "A payee with a very long name that goes on and on and on and on", memo: "A memo that is also rather long for a phone", amount: 99_999_999_999, category: { kind: "income" },
    });
    await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    assert.equal(await noHorizontalScroll(page), true);
    const row = page.locator(".rrow").first();
    assert.equal(await row.isVisible(), true);
    assert.ok((await row.boundingBox())!.width <= 390 - 32 + 1);
    assert.equal(compact(await row.locator(".amt").innerText()), "999,999,999.99");
    if (scheme === "dark") {
      assert.equal(await page.locator(".reg").evaluate((node) => getComputedStyle(node).backgroundColor), "rgb(22, 33, 42)");
    }
    assert.deepEqual(app.pageErrors, []);
  });
}

test("in the dark theme on desktop the entry row saves income and the register reads well", { timeout: 45_000 }, async (t) => {
  const app = await openApp(t, { colorScheme: "dark" });
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const entry = page.locator("form.entry");
  await entry.getByRole("combobox", { name: "Category" }).fill("Income");
  await entry.getByRole("combobox", { name: "Category" }).press("Enter");
  await entry.getByLabel("Payee").fill("Acme");
  await entry.getByLabel("Amount").fill("10");
  await entry.getByLabel("Amount").press("Enter");
  await page.locator(".rrow").first().waitFor();
  assert.equal(await page.locator(".reg").evaluate((node) => getComputedStyle(node).backgroundColor), "rgb(22, 33, 42)");
  assert.equal(await noHorizontalScroll(page), true);
  assert.deepEqual(app.pageErrors, []);
});

test("a new transaction's date defaults to the server's today, not the browser's", { timeout: 60_000 }, async (t) => {
  // Kiritimati (UTC+14) is always a day or more ahead of Pago Pago (UTC−11).
  const serverZone = "Pacific/Pago_Pago";
  const app = await openApp(t, { serverTimeZone: serverZone, browserTimeZone: "Pacific/Kiritimati" });
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  const serverToday = new Intl.DateTimeFormat("en-CA", { timeZone: serverZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);

  const entry = page.locator("form.entry");
  assert.equal(await entry.getByLabel("Date").inputValue(), serverToday);
  await entry.getByRole("combobox", { name: "Category" }).fill("Inc");
  await entry.getByRole("combobox", { name: "Category" }).press("Enter");
  await entry.getByLabel("Amount").fill("20");
  await entry.getByLabel("Amount").press("Enter");
  await page.locator("#snack-msg", { hasText: "Added" }).waitFor();
  assert.equal(await entry.locator(".note, [role=alert]").filter({ hasText: "future" }).count(), 0);
  assert.deepEqual(app.pageErrors, []);
});

for (const action of ["Save", "Delete"]) {
  for (const failure of ["read", "render"] as const) {
    test(`inline ${action} closes after a failed ${failure} and Undo clears the warning`, async (t) => {
      const { page, url, pageErrors } = await openApp(t);
      const { budgetId, checking } = await household(url);
      const account = `/api/accounts/${checking.id}`;
      await post(url, `${account}/transactions`, { date: today(), payee: "Original", amount: 500, category: { kind: "income" } });
      await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
      await ready(page);
      const months = "**/api/page/**";
      await failRefresh(page, months, failure);
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && !request.url().endsWith("/preview")) writes.push(request.method());
      });
      await page.locator(".rrow").click();
      const editor = page.locator("form.edit");
      if (action === "Save") await editor.getByLabel("Payee").fill("Changed");
      await editor.getByRole("button", { name: action }).click();
      const note = page.locator(".page > .note");
      await note.filter({ hasText: "saved, but the register could not refresh" }).waitFor();
      assert.equal(await editor.count(), 0);
      assert.deepEqual(await page.locator(".rrow .pn").allTextContents(), action === "Save" ? ["Changed"] : []);
      assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), action === "Save" ? "Balance $1,005.00" : "Balance $1,000.00");
      assert.deepEqual(writes, [action === "Save" ? "PATCH" : "DELETE"]);
      const stored = async () => {
        const response = await fetch(`${url}${account}/months/${today().slice(0, 7)}`);
        const data = await response.json() as { transactions: { payee: string }[] };
        return data.transactions.map((row) => row.payee);
      };
      assert.deepEqual(await stored(), action === "Save" ? ["Changed"] : []);
      await page.unroute(months);
      await page.getByRole("button", { name: "Undo" }).click();
      await eventually(async () => assert.equal(await note.textContent(), ""));
      assert.deepEqual(await stored(), ["Original"]);
      assert.equal(pageErrors.length, failure === "read" ? 0 : 1);
      if (failure === "render") assert.match(pageErrors[0]!, /^console\.error: /);
    });
  }
}

test("a saved edit updates balances before a slow refresh and retries only the read", { timeout: 30_000 }, async (t) => {
  const { page, url, pageErrors } = await openApp(t);
  const { budgetId, checking } = await household(url);
  const account = `/api/accounts/${checking.id}`;
  await post(url, `${account}/transactions`, { date: today(), payee: "Wages", amount: 500, category: { kind: "income" } });
  await post(url, `${account}/transactions`, { date: today(), payee: "Bonus", amount: 200, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  let writes = 0;
  page.on("request", (request) => { if (request.method() !== "GET" && !request.url().endsWith("/preview")) writes++; });
  await page.route("**/api/page/**", async (route) => {
    if (++reads === 1) {
      await blocked;
      await route.fulfill({ status: 503, json: {} });
    } else await route.continue();
  });
  await page.locator(".rrow", { hasText: "Wages" }).click();
  await page.locator("form.edit").getByLabel("Amount").fill("10");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  try {
    await eventually(() => assert.equal(reads, 1));
    assert.equal(await page.getByRole("button", { name: "Undo" }).isVisible(), true);
    assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), "Balance $1,012.00");
    assert.deepEqual(await page.locator(".rrow .bal").allTextContents(), ["1,012.00", "1,010.00"]);
    assert.equal(compact(await page.locator("#side-list li.row").first().innerText()), "Checking 1,012.00");
  } finally {
    release();
  }
  const note = page.locator(".page > .note");
  await note.filter({ hasText: "saved, but the register" }).waitFor();
  await page.locator(".rrow", { hasText: "Bonus" }).click();
  const draft = page.locator("form.edit").getByLabel("Payee");
  await draft.fill("Next draft");
  await eventually(async () => assert.equal(await note.textContent(), ""));
  assert.equal(await draft.inputValue(), "Next draft");
  assert.equal(await draft.evaluate((input) => document.activeElement === input), true);
  assert.equal(reads, 2);
  assert.equal(writes, 1);
  assert.deepEqual(pageErrors, []);
});

test("a deleted transaction cannot be submitted again if neither response can be drawn", { timeout: 30_000 }, async (t) => {
  const { page, url, pageErrors } = await openApp(t);
  const { budgetId, checking } = await household(url);
  const account = `/api/accounts/${checking.id}`;
  const item = await post(url, `${account}/transactions`, { date: today(), amount: 500, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route(`**/api/transactions/${item.id}?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), register: {} } });
  });
  let reads = 0;
  await page.route("**/api/page/**", (route) => {
    reads++;
    return route.fulfill({ json: {} });
  });
  await page.locator(".rrow").click();
  await page.getByRole("button", { name: "Delete" }).click();
  await page.locator(".page > .note").filter({ hasText: "Retrying automatically" }).waitFor();
  assert.equal(await page.locator("form.edit, .rrow").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Undo" }).isVisible(), true);
  await page.locator(".page > .note").filter({ hasText: "Reload to refresh." }).waitFor();
  assert.equal(reads, 4, "The initial read and three retries.");
  assert.equal(pageErrors.length, 1);
});

test("a delayed register read cannot put a deleted row back out of sync after Undo", { timeout: 30_000 }, async (t) => {
  const { page, url, pageErrors } = await openApp(t);
  const { budgetId, checking } = await household(url);
  const account = `/api/accounts/${checking.id}`;
  await post(url, `${account}/transactions`, { date: today(), payee: "Wages", amount: 500, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const months = "**/api/page/**";
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  await page.route(months, async (route) => {
    if (++reads > 1) return route.continue();
    await blocked;
    await route.fulfill({ json: { balance: 100_000, transactions: [] } });
  });
  await page.locator(".rrow").click();
  await page.getByRole("button", { name: "Delete" }).click();
  try {
    await eventually(() => assert.equal(reads, 1));
    assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), "Balance $1,000.00");
    const undoRead = page.waitForResponse(months);
    await page.getByRole("button", { name: "Undo" }).click();
    await undoRead;
    await page.locator(".rrow", { hasText: "Wages" }).waitFor();
  } finally {
    release();
  }
  await eventually(() => assert.equal(reads, 2));
  await page.waitForLoadState("networkidle");
  assert.equal(compact(await page.locator(".acct-summary .closing").innerText()), "Balance $1,005.00");
  assert.deepEqual(await page.locator(".rrow .pn").allTextContents(), ["Wages"]);
  assert.deepEqual(pageErrors, []);
});

test("a saved edit keeps the confirmed payee when both register responses are undrawable", { timeout: 30_000 }, async (t) => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  const account = `/api/accounts/${checking.id}`;
  const item = await post(url, `${account}/transactions`, { date: today(), payee: "Original", amount: 500, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route(`**/api/transactions/${item.id}?*`, async (route) => {
    const response = await route.fetch();
    const saved = await response.json();
    await route.fulfill({ response, json: { ...saved, snapshot: { ...saved.snapshot, register: {} } } });
  });
  await failRefresh(page, "**/api/page/**", "render");
  await page.locator(".rrow").click();
  await page.locator("form.edit").getByLabel("Payee").fill("Changed");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".page > .note").filter({ hasText: "Retrying automatically" }).waitFor();
  assert.equal(await page.locator("form.edit").count(), 0);
  assert.deepEqual(await page.locator(".rrow .pn").allTextContents(), ["Changed"]);
});

test("Undo of an addition closes the editor for the removed transaction", { timeout: 30_000 }, async (t) => {
  const { page, url, pageErrors } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const entry = page.locator("form.entry");
  const category = entry.getByRole("combobox", { name: "Category" });
  await category.fill("Inc");
  await category.press("Enter");
  await entry.getByLabel("Amount").fill("10");
  await entry.getByLabel("Amount").press("Enter");
  await page.locator(".rrow").click();
  await page.locator("form.edit").waitFor();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.locator("form.edit").waitFor({ state: "detached" });
  assert.equal(await page.locator(".rrow").count(), 0);
  assert.deepEqual(pageErrors, []);
});

test("ticking a register row saves both ways without opening the editor", async (t) => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 500, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const tick = page.getByRole("row").getByRole("checkbox", { name: "Cleared" });
  for (const cleared of [true, false]) {
    assert.equal(await tick.isChecked(), !cleared);
    await tick.press("Space");
    await eventually(async () => {
      assert.equal(await page.locator("form.edit").count(), 0);
      assert.equal(await tick.isEnabled(), true);
      assert.equal(await tick.isChecked(), cleared);
      assert.ok(await tick.evaluate(node => node === document.activeElement));
      assert.equal(compact(await page.locator(".acct-summary").innerText()),
        cleared ? "Balance $1,005.00 Cleared $1,005.00 Uncleared 0 Reconcile" : "Balance $1,005.00 Cleared $1,000.00 Uncleared 1 Reconcile");
    });
    await page.reload();
    await ready(page);
    assert.equal(await tick.isChecked(), cleared);
  }
});

async function openClearedBonus(t: TestContext, width: number) {
  const { page, url } = await openApp(t, { width });
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, {
    payee: "Bonus", amount: 5000, cleared: true, category: { kind: "income" },
  });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const current = async () => (await (await fetch(`${url}/api/accounts/${checking.id}/transactions`)).json()).transactions[0];
  return { page, current };
}

for (const width of [1280, 390]) {
  test(`cleared deletes, amount and date changes require confirmation at ${width}px`, async (t) => {
    const { page, current } = await openClearedBonus(t, width);
    const row = page.locator(".rrow");
    const editor = page.locator("form.edit, .tx-sheet");
    const prompts = confirmations(page);
    const confirm = async (name: string, originalAmount: number) => {
      const button = editor.getByRole("button", { name, exact: true });
      prompts.accept = false;
      await button.click();
      await eventually(() => assert.deepEqual(prompts.messages, [warning]));
      const saved = await current();
      assert.equal(saved.date, today());
      assert.equal(saved.amount, originalAmount);
      prompts.accept = true;
      await button.click();
      await editor.waitFor({ state: "detached" });
      assert.deepEqual(prompts.messages.splice(0), [warning, warning]);
    };
    await row.click();
    await confirm("Delete", 5000);
    const undo = page.locator("#snack").getByRole("button", { name: "Undo" });
    await undo.waitFor();
    assert.equal(await row.count(), 0);
    await undo.click();
    assert.equal(await row.getByRole("checkbox", { name: "Cleared" }).isChecked(), true);
    await row.click();
    await editor.getByLabel("Amount").fill("75");
    await confirm("Save", 5000);
    await row.filter({ hasText: "75.00" }).click();
    await editor.getByLabel("Date").fill(iso(localDate(1)));
    await confirm("Save", 7500);
    assert.equal((await current()).date, iso(localDate(1)));
  });
}

test("cleared payee, memo and category edits and uncleared changes save without asking", async (t) => {
  const { page } = await openClearedBonus(t, 1280);
  const { messages } = confirmations(page);
  const row = page.locator(".rrow");
  await row.click();
  const editor = page.locator("form.edit");
  await editor.getByLabel("Payee").fill("Refund");
  await editor.getByLabel("Memo").fill("Correction");
  const category = editor.getByRole("combobox", { name: "Category" });
  await category.fill("Visa");
  await category.press("Enter");
  const save = editor.getByRole("button", { name: "Save" });
  await save.click();
  await row.waitFor();
  assert.deepEqual((await row.getByRole("cell").allInnerTexts()).slice(2, 5), ["Refund", "From Visa", "Correction"]);
  const tick = row.getByRole("checkbox");
  await tick.uncheck();
  await eventually(async () => assert.equal(await tick.isEnabled(), true));
  await row.click();
  await editor.getByLabel("Amount").fill("80");
  await save.click();
  await row.filter({ hasText: "80.00" }).click();
  await editor.getByRole("button", { name: "Delete" }).click();
  await page.locator("#snack-msg", { hasText: "Deleted" }).waitFor();
  assert.deepEqual(messages, []);
});

test("Undo after clearing and changing an amount together restores both without asking", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 500, category: { kind: "income" } });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const { messages } = confirmations(page);
  const row = page.locator(".rrow");
  await row.click();
  const editor = page.locator("form.edit");
  await editor.getByLabel("Cleared").check();
  await editor.getByLabel("Amount").fill("75");
  await editor.getByRole("button", { name: "Save" }).click();
  await row.filter({ hasText: "75.00" }).waitFor();
  await page.locator("#snack").getByRole("button", { name: "Undo" }).click();
  await eventually(async () => {
    assert.deepEqual(messages, []);
    assert.equal(await row.getByRole("checkbox").isChecked(), false);
    assert.match(await row.innerText(), /\b5\.00/);
  });
});

test("Reconcile compares across months, keeps ticks and only records a match", async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  const previous = iso(localDate(new Date().getDate()));
  for (const date of [today(), previous]) {
    await post(app.url, `/api/accounts/${checking.id}/transactions`, { date, amount: 500, category: { kind: "income" }, payee: date });
  }
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const start = page.getByRole("button", { name: "Reconcile", exact: true });
  const done = page.getByRole("button", { name: "Done", exact: true });
  const bank = page.getByLabel("Bank balance", { exact: true });
  const date = page.getByLabel("Bank balance date");
  assert.equal(await start.isVisible(), true);
  await page.locator(".rrow").click();
  const memo = page.locator("form.edit").getByLabel("Memo");
  await memo.fill("Unfinished");
  await start.click();
  assert.equal(await memo.isVisible(), true);
  assert.equal(await memo.inputValue(), "Unfinished");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  const entryDate = page.locator("form.entry").getByLabel("Date");
  await entryDate.fill(previous);
  await start.click();
  assert.equal(await entryDate.inputValue(), previous);
  assert.equal(await bank.inputValue(), "");
  assert.equal(await date.inputValue(), today());
  await bank.fill("1010");
  const rows = page.locator(".rrow");
  await eventually(async () => assert.deepEqual(await rows.locator(".pn").allInnerTexts(), [previous, today()]));
  await rows.last().click();
  await memo.fill("Keep this draft");
  await date.fill(previous);
  assert.equal(await date.inputValue(), today());
  assert.equal(await memo.inputValue(), "Keep this draft");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/reconcile**", async route => { await gate; await route.continue(); });
  try {
    await rows.first().getByRole("checkbox").press("Space");
    await page.getByText("$1,005.00", { exact: true }).waitFor();
    assert.deepEqual(await rows.locator(".pn").allInnerTexts(), [today()]);
    assert.ok(await rows.getByRole("checkbox").evaluate(node => node === document.activeElement));
  } finally {
    release();
  }
  await page.locator("#snack").getByRole("button", { name: "Undo" }).click();
  await eventually(async () => assert.equal(await rows.count(), 2));
  await date.fill(iso(localDate(1)));
  await eventually(async () => assert.deepEqual(await rows.locator(".pn").allInnerTexts(), [previous]));
  // Clearing removes the row, so check the result instead of asking Playwright to recheck a detached input.
  await rows.getByRole("checkbox", { name: "Cleared" }).press("Space");
  await eventually(async () => {
    assert.equal(await rows.count(), 0);
    assert.ok(await done.evaluate(node => node === document.activeElement));
    assert.equal(compact(await page.locator(".difference").innerText()), "Difference $5.00 Done");
  });
  await done.click();
  await start.waitFor();
  assert.deepEqual(await rows.locator(".pn").allInnerTexts(), [today()]);
  await start.click();
  assert.equal(await bank.inputValue(), "");
  await bank.fill("1005");
  await done.click();
  await start.waitFor();
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  assert.match(await page.locator(".orow").first().innerText(), new RegExp(todayLabel()));
});

test("phone Reconcile signs card balances and keeps New transaction and editing within reach", async (t) => {
  const app = await openApp(t, { width: 390, height: 844, touch: true });
  const { page } = app;
  const { budgetId, visa } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${visa.id}`);
  await ready(page);
  await page.getByRole("button", { name: "Reconcile" }).tap();
  const bank = page.getByLabel("Bank balance", { exact: true });
  await bank.fill("400");
  const done = page.getByRole("button", { name: "Done", exact: true });
  assert.ok((await done.boundingBox())!.y > 750);
  const gap = page.locator(".difference");
  assert.match(compact(await gap.innerText()), /Difference \$12.09/);
  await page.getByRole("radio", { name: "In credit" }).tap();
  assert.match(compact(await gap.innerText()), /Difference \$812.09/);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.getByRole("radio", { name: "Owed" }).isChecked(), true);
  assert.match(compact(await gap.innerText()), /Difference \$12.09/);
  assert.equal(await noHorizontalScroll(page), true);
  await page.getByRole("button", { name: "New transaction" }).tap();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Amount").fill("12");
  await sheet.getByLabel("Payee").fill("Refund");
  await sheet.getByRole("combobox", { name: "Category" }).tap();
  await sheet.getByRole("option", { name: /Income/ }).tap();
  await sheet.getByRole("button", { name: "Save and close" }).tap();
  await page.locator(".rrow", { hasText: "Refund" }).tap();
  await sheet.getByLabel("Amount").fill("12.09");
  await sheet.getByRole("switch", { name: "Cleared" }).check();
  await sheet.getByRole("button", { name: "Save", exact: true }).tap();
  await eventually(async () => assert.match(compact(await gap.innerText()), /Difference \$0.00/));
  await done.tap();
  await page.getByRole("button", { name: "Reconcile" }).waitFor();
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  assert.ok(compact(await page.locator(".orow", { hasText: "Visa" }).innerText()).includes("Last reconciled date " + todayLabel()));
});

test("Reconcile lets the owner retry failed reads and Done without losing the bank balance", async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking } = await household(app.url);
  await page.goto(`${app.url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const route = "**/reconcile**";
  await page.route(route, request => request.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Try again later." } } }));
  await page.getByRole("button", { name: "Reconcile" }).click();
  const bank = page.getByLabel("Bank balance", { exact: true });
  await bank.fill("1000");
  await page.getByText("Try again later.").waitFor();
  const retry = page.getByRole("button", { name: "Retry" });
  assert.equal(await retry.isVisible(), true);
  await page.unroute(route);
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  const date = page.getByLabel("Bank balance date");
  await date.fill(iso(localDate(-1)));
  const done = page.getByRole("button", { name: "Done", exact: true });
  await done.click();
  await page.getByText(/starting date through today/).waitFor();
  assert.equal(await date.getAttribute("aria-invalid"), "true");
  await date.fill(today());
  assert.equal(await date.getAttribute("aria-invalid"), null);
  await bank.fill("1.999");
  await done.click();
  await eventually(async () => assert.equal(await bank.getAttribute("aria-invalid"), "true"));
  await bank.fill("1000");
  assert.equal(await bank.getAttribute("aria-invalid"), null);

  // A deposit clears on another device while the page still shows a match.
  await post(app.url, `/api/accounts/${checking.id}/transactions`, { amount: 100, category: { kind: "income" }, cleared: true });
  await done.click();
  await eventually(async () => assert.match(await page.locator(".difference").innerText(), /−\$1\.00/));
  await page.getByText(/balance changed/i).waitFor();
  assert.equal(await bank.inputValue(), "1000");
  await done.click();
  await page.getByRole("button", { name: "Reconcile" }).waitFor();
  await page.goto(`${app.url}/budgets/${budgetId}/accounts`);
  await ready(page);
  assert.equal(await page.locator(".orow").first().locator(".matched").innerText(), "—");
});

test("queued ticks survive a repaint while the second save is pending", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  for (const payee of ["First", "Second"]) {
    await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 500, category: { kind: "income" }, payee });
  }
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const ticks = page.locator(".rrow").getByRole("checkbox");
  const saves: (() => Promise<void>)[] = [];
  await page.route("**/api/transactions/*", route => { saves.push(() => route.continue()); });
  await ticks.first().click();
  await ticks.last().click();
  await eventually(() => assert.equal(saves.length, 1));
  await saves[0]!();
  await eventually(() => assert.equal(saves.length, 2));
  assert.ok(await ticks.last().isChecked());
  assert.equal(await ticks.last().evaluate(node => getComputedStyle(node).cursor), "progress");
  await saves[1]!();
  await page.getByText("$1,010.00", { exact: true }).last().waitFor();
  await eventually(async () => assert.equal(await ticks.last().isEnabled(), true));
});

test("an unconfirmed entry never sent to the server stays editable after Retry", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let writes = 0;
  await page.route("**/transactions?*", async route => {
    writes++;
    if (writes === 1) await route.abort();
    else await route.continue();
  });
  const entry = page.locator("form.entry");
  await entry.getByLabel("Payee").fill("Workshop");
  const category = entry.getByLabel("Category");
  await category.fill("Inc");
  await category.press("Enter");
  const amount = entry.getByLabel("Amount");
  await amount.fill("42");
  await amount.press("Enter");
  await page.getByText(/couldn’t confirm/i).waitFor({ timeout: 3000 });
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByText(/Register refreshed/).waitFor();
  assert.equal(await page.locator(".rrow").count(), 0);
  assert.equal(await entry.getByLabel("Payee").inputValue(), "Workshop");
  assert.equal(await amount.inputValue(), "42");
  assert.equal(writes, 1);
  await amount.press("Enter");
  await page.locator(".rrow").filter({ hasText: "Workshop" }).waitFor();
  assert.equal(writes, 2);
});

test("phone: an unconfirmed save survives a failed refresh and reveals the committed row without resubmitting", async t => {
  const { page, url } = await openApp(t, { width: 390, height: 844, touch: true });
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let writes = 0;
  await page.route("**/transactions?*", async route => {
    writes++;
    await route.fetch();
    await route.abort();
  });
  await page.route("**/api/page/**", route => route.abort(), { times: 1 });
  await page.getByRole("button", { name: "New transaction" }).tap();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Amount").fill("42");
  await sheet.getByLabel("Payee").fill("Workshop");
  await sheet.getByLabel("Category").tap();
  await sheet.getByRole("option", { name: "Income" }).tap();
  await sheet.getByRole("button", { name: "Save and close" }).tap();
  const retry = sheet.getByRole("button", { name: "Retry" });
  await retry.tap({ timeout: 3000 });
  await sheet.getByText(/couldn’t refresh.*couldn’t confirm/i).waitFor();
  await retry.tap();
  await sheet.waitFor({ state: "hidden" });
  await page.locator(".rrow").filter({ hasText: "Workshop" }).waitFor();
  assert.equal(await page.locator(".rrow").count(), 1);
  assert.ok(await noHorizontalScroll(page));
  const resume = page.getByRole("button", { name: "Resume draft" });
  assert.equal(await resume.evaluate(button => {
    const label = document.createRange();
    label.selectNodeContents(button);
    return label.getClientRects().length;
  }), 1, "Resume draft fits on one line");
  await resume.tap();
  // A resumed sheet needs to keep following the keyboard just like a new one.
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { value: 480, configurable: true });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  const save = (await sheet.getByRole("button", { name: "Save and close" }).boundingBox())!;
  assert.ok(save.y >= 0 && save.y + save.height <= 480, "Resumed actions stay above the keyboard");
  const memo = sheet.getByLabel("Memo");
  await memo.focus();
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { value: 340, configurable: true });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  const bounds = (await memo.boundingBox())!;
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 340, "Resumed memo remains visible");
  assert.equal(await sheet.getByLabel("Payee").inputValue(), "Workshop");
  assert.equal(await sheet.getByLabel("Amount").inputValue(), "42");
  assert.equal(writes, 1);
});

test("connection Retry refreshes a loaded register without replacing unfinished input", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const payee = page.locator("form.entry").getByLabel("Payee");
  await payee.fill("Work in progress");
  await post(url, `/api/accounts/${checking.id}/transactions`, { date: today(), amount: 4200, category: { kind: "income" }, payee: "Other device" });
  await page.context().setOffline(true);
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor({ timeout: 3000 });
  await page.context().setOffline(false);
  await retry.click();
  await page.locator(".rrow").filter({ hasText: "Other device" }).waitFor();
  assert.equal(await payee.inputValue(), "Work in progress");
});

for (const phone of [false, true]) {
  test(`${phone ? "phone" : "desktop"}: a retained edit can revert a committed change after Retry`, async t => {
    const { page, url } = await openApp(t, phone ? { width: 390, height: 844, touch: true } : {});
    const { budgetId, checking } = await household(url);
    await post(url, `/api/accounts/${checking.id}/transactions`, { date: today(), amount: 4200, category: { kind: "income" }, payee: "Workshop" });
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    let writes = 0;
    await page.route("**/api/transactions/*", async route => {
      if (route.request().method() !== "PATCH" || ++writes > 1) return route.continue();
      await route.fetch();
      await route.abort();
    });
    await page.locator(".rrow").click();
    const editor = phone ? page.getByRole("dialog") : page.locator("form.edit");
    const payee = editor.getByLabel("Payee");
    const save = editor.getByRole("button", { name: "Save", exact: true });
    await payee.fill("Workshop payment");
    await save.click();
    await page.getByRole("button", { name: "Retry" }).click();
    await page.locator(".rrow").filter({ hasText: "Workshop payment" }).waitFor({ timeout: 3000 });
    if (phone) await page.getByRole("button", { name: "Resume draft" }).click();
    assert.equal(await payee.inputValue(), "Workshop payment");
    assert.equal(writes, 1);
    await payee.fill("Workshop");
    await save.click();
    await editor.waitFor({ state: "hidden" });
    assert.equal(writes, 2);
    await page.locator(".rrow").getByText("Workshop", { exact: true }).waitFor();
  });
}

test("connection Retry after a confirmed save clears the stale refresh warning", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route("**/api/page/**", route => route.abort(), { times: 1 });
  const entry = page.locator("form.entry");
  await entry.getByLabel("Payee").fill("Workshop");
  await entry.getByLabel("Category").fill("Inc");
  await entry.getByLabel("Category").press("Enter");
  await entry.getByLabel("Amount").fill("42");
  await entry.getByLabel("Amount").press("Enter");
  const warning = page.getByText(/Your change was saved/);
  await warning.waitFor();
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  assert.equal(await warning.isVisible(), false);
  assert.equal(await page.locator(".rrow").count(), 1);
});

for (const scenario of ["same month", "changed while pending", "blank in past month", "outside month range"]) {
  test(`an unconfirmed entry checks the submitted date once: ${scenario}`, async t => {
    const { page, url } = await openApp(t);
    const { budgetId, checking } = await household(url);
    const past = iso(localDate(new Date().getDate()));
    const blank = scenario === "blank in past month";
    const query = blank ? `?month=${past.slice(0, 7)}` : "";
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}${query}`);
    await ready(page);
    const entry = page.locator("form.entry");
    const date = entry.getByLabel("Date");
    const submitted = blank ? "" : scenario === "same month" ? today() : scenario === "outside month range" ? "2020-05-04" : past;
    let writes = 0;
    await page.route("**/transactions?*", async route => {
      writes++;
      const response = await route.fetch();
      if (scenario === "changed while pending") await date.fill(today());
      assert.equal(response.status(), scenario === "outside month range" ? 400 : 201);
      await route.abort();
    });
    await date.fill(submitted);
    await enterIncome(entry);
    await page.getByRole("button", { name: "Retry" }).click();
    const notice = page.getByRole("alert").filter({ hasText: "Register refreshed" });
    await notice.waitFor({ timeout: 3000 });
    if (scenario === "same month") assert.equal(await page.locator(".rrow").filter({ hasText: "Workshop" }).count(), 1);
    else if (scenario === "outside month range") assert.match(await notice.innerText(), /outside.*range/i);
    else assert.match(await notice.innerText(), /Workshop.*42\.00/);
    assert.equal(await date.inputValue(), scenario === "changed while pending" ? today() : submitted);
    assert.equal(writes, 1);
  });
}

async function enterIncome(entry: Locator) {
  await entry.getByLabel("Payee").fill("Workshop");
  await entry.getByLabel("Category").fill("Inc");
  await entry.getByLabel("Category").press("Enter");
  await entry.getByLabel("Amount").fill("42");
  await entry.getByLabel("Amount").press("Enter");
}

test("a pending edit cannot switch to a different row", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  for (const payee of ["First", "Second"]) {
    await post(url, `/api/accounts/${checking.id}/transactions`, { date: today(), amount: 4200, category: { kind: "income" }, payee });
  }
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/transactions/*", async route => {
    await gate;
    await route.abort();
  });
  await page.locator(".rrow").filter({ hasText: "First" }).click();
  const payee = page.locator("form.edit").getByLabel("Payee");
  await payee.fill("First edited");
  await payee.press("Enter");
  await page.locator(".rrow").filter({ hasText: "Second" }).click();
  release();
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByText(/Register refreshed/).waitFor();
  assert.equal(await payee.inputValue(), "First edited");
});

test("invalid resubmission keeps uncertainty and keyboard Retry through a failed read", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route("**/transactions?*", route => route.abort());
  await page.route("**/api/page/**", route => route.abort(), { times: 1 });
  const entry = page.locator("form.entry");
  await enterIncome(entry);
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  await entry.getByLabel("Amount").fill("");
  await entry.getByLabel("Amount").press("Enter");
  await page.getByText(/Enter an amount/).waitFor();
  assert.equal(await retry.count(), 1);
  await retry.focus();
  await page.keyboard.press("Enter");
  await page.getByText(/Couldn’t refresh.*couldn’t confirm/).waitFor();
  assert.ok(await retry.evaluate(button => document.activeElement === button));
  await page.keyboard.press("Enter");
  await page.getByText(/Register refreshed/).waitFor();
  assert.equal(await entry.locator(":focus").count(), 1);
});

test("a lost Cleared response is checked without repeating the tick", async t => {
  const { url, page } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { date: today(), amount: 2500, category: { kind: "income" }, payee: "Workshop" });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let writes = 0;
  await page.route("**/api/transactions/*", async route => {
    writes++;
    await route.fetch();
    await route.abort();
  });
  const tick = page.locator(".rrow").getByRole("checkbox");
  await tick.click();
  await page.getByText(/couldn’t confirm the Cleared change/).waitFor();
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  assert.ok(await tick.isChecked());
  assert.equal(writes, 1);
});

test("a failed Reconcile refresh keeps a single Retry and the uncertain draft", async t => {
  const { url, page } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const initial = page.waitForResponse("**/reconcile**");
  await page.getByRole("button", { name: "Reconcile" }).click();
  await initial;
  await page.route("**/transactions?*", route => route.abort());
  await page.route("**/reconcile**", route => route.abort(), { times: 1 });
  const entry = page.locator("form.entry");
  await enterIncome(entry);
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await page.getByText(/Couldn’t refresh.*couldn’t confirm/).waitFor();
  assert.equal(await retry.count(), 1);
  await retry.click();
  await page.getByText(/Register refreshed/).waitFor();
  assert.equal(await entry.getByLabel("Amount").inputValue(), "42");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`phone navigation and transaction controls stay reachable by touch in ${colorScheme} mode`, { timeout: 45_000 }, async (t) => {
    const { url, page, pageErrors } = await openApp(t, { width: 390, height: 844, touch: true, colorScheme });
    const { budgetId, checking } = await household(url);
    const other = await seedBudget(url, "Holiday");
    await page.goto(`${url}/budgets/${budgetId}/buckets`);
    await ready(page);
    await page.getByRole("button", { name: "Previous month" }).tap();
    await ready(page);
    const month = new URL(page.url()).search;
    assert.match(month, /^\?month=\d{4}-\d{2}$/);
    await page.getByRole("link", { name: "Accounts", exact: true }).tap();
    await page.getByRole("table", { name: "Accounts" }).getByRole("link", { name: "Checking" }).tap();
    await ready(page);
    assert.equal(page.url(), `${url}/budgets/${budgetId}/accounts/${checking.id}${month}`);
    await page.getByRole("button", { name: "New transaction" }).tap();
    const sheet = page.getByRole("dialog");
    const memo = sheet.getByLabel("Memo");
    await memo.fill("Bus fare");

    // A keyboard covering the bottom of the layout viewport.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, "height", { value: 480, configurable: true });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    for (const control of [memo, sheet.getByRole("button", { name: "Save and close" })]) {
      const box = (await control.boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= 480, `control ends at ${box.y + box.height}`);
    }
    // Rotate with the keyboard still open. Even the header and footer may need to scroll.
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, "height", { value: 160, configurable: true });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    assert.equal(await memo.inputValue(), "Bus fare");
    const box = (await memo.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= 160, `landscape memo ends at ${box.y + box.height}`);
    for (const name of ["Save and close", "Close"]) {
      const button = sheet.getByRole("button", { name, exact: true });
      await button.scrollIntoViewIfNeeded();
      const bounds = (await button.boundingBox())!;
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 160, `${name} ends at ${bounds.y + bounds.height}`);
    }
    await sheet.getByRole("button", { name: "Close", exact: true }).tap();
    await page.evaluate(() => { Reflect.deleteProperty(window.visualViewport!, "height"); });
    await page.getByRole("link", { name: "Settings" }).tap();
    await ready(page);
    assert.equal(page.url(), `${url}/settings`);
    await page.locator("#budget-button").tap();
    await page.getByRole("button", { name: "Holiday" }).tap();
    await ready(page);
    await page.getByRole("link", { name: "Buckets", exact: true }).tap();
    await ready(page);
    assert.equal(new URL(page.url()).pathname, `/budgets/${other}/buckets`);
    assert.deepEqual(pageErrors, []);
  });
}

test("Back leaves the register and its sheet together", async (t) => {
  const { url, page } = await openApp(t, { width: 390, height: 844, touch: true });
  const { budgetId } = await household(url);
  const accounts = `${url}/budgets/${budgetId}/accounts`;
  await page.goto(accounts);
  await page.getByRole("table", { name: "Accounts" }).getByRole("link", { name: "Checking" }).tap();
  await page.getByRole("button", { name: "New transaction" }).tap();
  await page.getByRole("dialog").waitFor();
  await page.goBack();
  await ready(page);
  assert.equal(page.url(), accounts);
  assert.equal(await page.getByRole("dialog").isVisible(), false);
  await page.getByRole("link", { name: "Buckets", exact: true }).tap();
  await ready(page);
  assert.equal(page.url(), `${url}/budgets/${budgetId}/buckets`);
});

test("Back during a pending save leaves the draft and any failure reachable", async t => {
  const { url, page } = await openApp(t, { width: 390, height: 844, touch: true });
  const { budgetId } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts`);
  await page.getByRole("table", { name: "Accounts" }).getByRole("link", { name: "Checking" }).tap();
  await page.getByRole("button", { name: "New transaction" }).tap();
  const register = page.url();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Payee").fill("Workshop");
  await sheet.getByLabel("Category").fill("Inc");
  await sheet.getByLabel("Category").press("Enter");
  await sheet.getByLabel("Amount").fill("42");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/transactions?*", async route => {
    await gate;
    await route.fulfill({ status: 500, json: { error: { code: "disk_full", message: "The disk is full." } } });
  });
  try {
    const pending = page.waitForRequest("**/transactions?*", { timeout: 4000 });
    await sheet.getByRole("button", { name: "Save and close" }).tap();
    await pending;
    await page.goBack();
  } finally {
    release();
  }
  await sheet.getByText("The disk is full.").waitFor({ timeout: 3000 });
  assert.equal(await sheet.getByLabel("Payee").inputValue(), "Workshop");
  assert.equal(page.url(), register);
});

for (const phone of [true, false]) {
  test(`dismissing an uncertain ${phone ? "sheet" : "entry"} leaves a visible Retry on the register`, async t => {
    const { url, page } = await openApp(t, phone ? { width: 390, height: 844, touch: true } : {});
    const { budgetId, checking } = await household(url);
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    let writes = 0;
    await page.route("**/transactions?*", async route => {
      writes++;
      await route.fetch();
      await route.abort();
    });
    if (phone) {
      await page.getByRole("button", { name: "New transaction" }).tap();
      const sheet = page.getByRole("dialog");
      await sheet.getByLabel("Amount").fill("42");
      await sheet.getByLabel("Payee").fill("Workshop");
      await sheet.getByLabel("Category").tap();
      await sheet.getByRole("option", { name: "Income" }).tap();
      await sheet.getByRole("button", { name: "Save and close" }).tap();
      await sheet.getByText(/couldn’t confirm/).waitFor();
      await sheet.getByRole("button", { name: "Close", exact: true }).tap();
    } else {
      const entry = page.locator("form.entry");
      await enterIncome(entry);
      await page.getByText(/couldn’t confirm/).waitFor();
      await entry.getByLabel("Amount").press("Escape");
    }
    const retry = page.locator("#main").getByRole("button", { name: "Retry" });
    await retry.waitFor({ timeout: 2500 });
    await retry.click();
    await page.locator(".rrow").filter({ hasText: "Workshop" }).waitFor();
    assert.equal(writes, 1);
  });
}

for (const undo of [false, true]) {
  test(`a lost phone ${undo ? "Undo" : "Delete"} response leaves a reachable warning and never replays the change`, async t => {
    const { url, page } = await openApp(t, { width: 390, height: 600, touch: true });
    const { budgetId, checking } = await household(url);
    const path = `/api/accounts/${checking.id}/transactions`;
    if (!undo) for (let i = 0; i < 15; i++) {
      await post(url, path, { date: today(), amount: 100, category: { kind: "income" }, payee: `Entry ${i}` });
    }
    await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
    await ready(page);
    let deletes = 0;
    await page.route("**/api/transactions/*", async route => {
      if (route.request().method() !== "DELETE") return route.continue();
      deletes++;
      await route.fetch();
      await route.abort();
    });
    const sheet = page.getByRole("dialog");
    if (undo) {
      await page.getByRole("button", { name: "New transaction" }).tap();
      await sheet.getByLabel("Amount").fill("42");
      await sheet.getByLabel("Payee").fill("Workshop");
      await sheet.getByLabel("Category").tap();
      await sheet.getByRole("option", { name: "Income" }).tap();
      await sheet.getByRole("button", { name: "Save and add another" }).tap();
      await sheet.getByRole("button", { name: "Undo" }).waitFor();
      await sheet.getByLabel("Payee").fill("Second draft");
      await sheet.getByRole("button", { name: "Undo" }).tap();
    } else {
      await page.locator(".rrow").last().tap();
      await sheet.getByRole("button", { name: "Delete" }).tap();
    }
    const retry = page.getByRole("button", { name: "Retry" });
    await retry.waitFor({ timeout: 3000 });
    await eventually(async () => {
      const bounds = (await retry.boundingBox())!;
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 600);
    });
    await retry.tap();
    await retry.waitFor({ state: "hidden" });
    assert.equal(await page.locator(".rrow").count(), undo ? 0 : 14);
    if (undo) {
      await page.getByRole("button", { name: "Resume draft" }).tap();
      assert.equal(await sheet.getByLabel("Payee").inputValue(), "Second draft");
    }
    assert.equal(deletes, 1);
  });
}

test("saving a separate entry keeps Retry for an unconfirmed edit after a failed read", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 100, category: { kind: "income" }, payee: "First" });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route("**/api/transactions/*", async route => {
    await route.fetch();
    await route.fulfill({ status: 504, json: { message: "Gateway timeout" } });
  }, { times: 1 });
  await page.locator(".rrow").click();
  const edit = page.locator("form.edit");
  await edit.getByLabel("Payee").fill("Edited");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry" });
  await page.route("**/api/page/**", route => route.abort(), { times: 1 });
  await retry.click({ timeout: 3000 });
  await page.getByText(/couldn’t refresh.*couldn’t confirm/i).waitFor();
  await enterIncome(page.locator("form.entry"));
  await page.locator(".rrow", { hasText: "Workshop" }).waitFor();
  assert.equal(await edit.getByLabel("Payee").inputValue(), "Edited");
  await retry.click({ timeout: 3000 });
  await page.getByText(/Register refreshed/).waitFor();
  await page.locator(".rrow", { hasText: "Edited" }).waitFor();
});

test("phone: another month's long transaction details fit beside Resume draft", async t => {
  const { page, url } = await openApp(t, { touch: true, width: 320, height: 844 });
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route("**/transactions?*", async route => {
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "New transaction" }).tap();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Amount").fill("1234567.89");
  await sheet.getByLabel("Payee").fill("Supermarket".repeat(5));
  await sheet.getByLabel("Category").tap();
  await sheet.getByRole("option", { name: "Income" }).tap();
  await sheet.getByLabel("Date").fill(iso(localDate(new Date().getDate())));
  await sheet.getByLabel("Memo").fill("A long description of the transaction");
  await sheet.getByRole("button", { name: "Save and close" }).tap();
  await sheet.getByRole("button", { name: "Retry" }).tap();
  const resume = page.getByRole("button", { name: "Resume draft" });
  await resume.waitFor({ timeout: 3000 });
  const notice = page.getByRole("status").filter({ has: resume });
  assert.equal(await notice.locator(".money").innerText({ timeout: 3000 }), "$1,234,567.89");
  await assertFullText(notice, "transaction details and Resume draft");
  assert.ok(await noHorizontalScroll(page));
  await resume.tap();
  assert.equal(await sheet.getByLabel("Payee").inputValue(), "Supermarket".repeat(5));
});

test("an unconfirmed entry survives saving a separate edit and can be dismissed after inspection", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 100, category: { kind: "income" }, payee: "First" });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let writes = 0;
  await page.route("**/transactions?*", async route => {
    writes++;
    await route.abort();
  });
  const entry = page.locator("form.entry");
  await enterIncome(entry);
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  await page.locator(".rrow").click();
  const payee = page.locator("form.edit").getByLabel("Payee");
  await payee.fill("Edited");
  await payee.press("Enter");
  await page.locator(".rrow", { hasText: "Edited" }).waitFor();
  await retry.click();
  await page.getByText(/Register refreshed/).waitFor();
  assert.equal(await entry.getByLabel("Payee").inputValue(), "Workshop");
  await entry.getByLabel("Amount").press("Escape");
  assert.equal(await retry.count(), 0);
  assert.equal(await page.getByText(/Register refreshed/).count(), 0);
  assert.equal(writes, 1);
});

test("phone Retry after an unsent entry resumes it for a single explicit save", async t => {
  const { page, url } = await openApp(t, { width: 390, height: 844, touch: true });
  const { budgetId, checking } = await household(url);
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  let writes = 0;
  await page.route("**/transactions?*", route => ++writes === 1 ? route.abort() : route.continue());
  await page.getByRole("button", { name: "New transaction" }).tap();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Amount").fill("42");
  await sheet.getByLabel("Payee").fill("Workshop");
  await sheet.getByLabel("Category").tap();
  await sheet.getByRole("option", { name: "Income" }).tap();
  const save = sheet.getByRole("button", { name: "Save and close" });
  await save.tap();
  await sheet.getByRole("button", { name: "Retry" }).tap();
  await page.getByRole("button", { name: "Resume draft" }).tap();
  assert.equal(writes, 1);
  assert.equal(await sheet.getByLabel("Payee").inputValue(), "Workshop");
  await save.tap();
  await page.locator(".rrow", { hasText: "Workshop" }).waitFor();
  assert.equal(writes, 2);
});

test("Reconcile keeps a queued edit when an earlier Cleared tick filters out its row", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  for (const payee of ["First", "Second"]) {
    await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 500, category: { kind: "income" }, payee });
  }
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  const initial = page.waitForResponse("**/reconcile**");
  await page.getByRole("button", { name: "Reconcile" }).click();
  await initial;
  const saves: (() => Promise<void>)[] = [];
  await page.route("**/api/transactions/*", route => { saves.push(() => route.continue()); });
  const first = page.locator(".rrow", { hasText: "First" });
  await first.getByRole("checkbox").click();
  await first.click();
  const edit = page.locator("form.edit");
  await edit.getByLabel("Memo").fill("Queued");
  await edit.getByLabel("Memo").press("Enter");
  await eventually(() => assert.equal(saves.length, 1));
  await saves[0]!();
  await eventually(() => assert.equal(saves.length, 2));
  await page.locator(".rrow", { hasText: "Second" }).click();
  assert.equal(await edit.getByLabel("Payee").inputValue(), "First");
  assert.equal(await edit.getByLabel("Memo").inputValue(), "Queued");
  await saves[1]!();
  await edit.waitFor({ state: "hidden" });
  await page.locator(".rrow", { hasText: "Second" }).click();
  assert.equal(await edit.getByLabel("Payee").inputValue(), "Second");
});

test("a confirmed phone edit clears the previous uncertainty before closing", async t => {
  const { page, url } = await openApp(t, { width: 390, height: 844, touch: true });
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 500, category: { kind: "income" }, payee: "First" });
  await page.goto(`${url}/budgets/${budgetId}/accounts/${checking.id}`);
  await ready(page);
  await page.route("**/api/transactions/*", route => route.abort(), { times: 1 });
  await page.locator(".rrow").tap();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Payee").fill("Edited");
  const save = sheet.getByRole("button", { name: "Save", exact: true });
  await save.tap();
  await sheet.getByRole("button", { name: "Retry" }).waitFor();
  // Hold the follow-up read so it cannot clear a stale warning for us.
  let release!: () => Promise<void>;
  await page.route("**/api/page/**", route => { release = () => route.continue(); });
  await save.tap();
  await page.locator("dialog.tx-sheet").waitFor({ state: "detached" });
  await page.locator(".rrow", { hasText: "Edited" }).waitFor();
  await eventually(() => assert.ok(release));
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  await release();
});

test("the read behind a register shown from memory replaces an older read after a save", async t => {
  const { page, url } = await openApp(t);
  const { budgetId, checking } = await household(url);
  const add = (amount: number, payee: string) => post(url, `/api/accounts/${checking.id}/transactions`, { amount, category: { kind: "income" }, payee });
  await add(500, "First");
  const register = `/budgets/${budgetId}/accounts/${checking.id}`;
  await page.goto(`${url}${register}`);
  await ready(page);
  await page.locator("#nav-accounts").click();
  await page.getByRole("heading", { level: 1, name: "Accounts" }).waitFor();
  await ready(page);

  // The read after the save is answered now and delivered late; the ones behind the page are answered when let go.
  const behind: (() => Promise<void>)[] = [];
  let late: (() => Promise<void>) | undefined;
  await page.route(address => address.pathname === `/api/page${register}`, async route => {
    if (new URL(route.request().url()).search) {
      const response = await route.fetch();
      late = () => route.fulfill({ response });
    } else behind.push(() => route.continue());
  });
  await page.goBack();
  await page.locator(".rrow", { hasText: "First" }).getByRole("checkbox", { name: "Cleared" }).click();
  await eventually(() => assert.ok(late));
  await add(4_200, "Second");
  const second = page.locator(".rrow", { hasText: "Second" });
  await eventually(async () => {
    for (const answer of behind.splice(0)) await answer();
    assert.equal(await second.count(), 1);
  });
  await late?.();
  await page.waitForTimeout(300);
  assert.equal(await second.count(), 1);
});
