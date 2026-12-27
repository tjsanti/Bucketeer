import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { createClient } from "../../src/client.js";
import type { Page as ServerPage } from "../../src/page.js";
import { eventually, noHorizontalScroll, openApp, openContext, ready, seedBudget } from "./harness.js";

const accountsPath = /\/budgets\/([^/]+)\/accounts$/;

test("first run creates a budget, and the picker renames, adds and switches budgets", { timeout: 45_000 }, async (t) => {
  const { url, page, pageErrors, foreignRequests } = await openApp(t);
  let failCreate = true;
  await page.route("**/api/budgets", async (route) => {
    if (failCreate && route.request().method() === "POST") {
      await route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Saving is temporarily unavailable." } } });
    } else {
      await route.continue();
    }
  });
  const picker = page.locator("#budget-button");
  const dialog = page.locator("dialog");

  await page.goto(url);
  await ready(page);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Start a budget");
  assert.equal(await picker.isVisible(), false, "No budgets yet, so nothing to pick.");
  assert.equal(await page.locator("#side-accounts").isVisible(), false);

  // A failed create keeps the typed name and says so.
  await page.getByLabel("Budget name").fill("Household");
  await page.getByRole("button", { name: "Create budget" }).click();
  await page.getByRole("alert").filter({ hasText: "Saving is temporarily unavailable." }).waitFor();
  assert.equal(await page.getByLabel("Budget name").inputValue(), "Household");
  assert.equal(await page.getByLabel("Budget name").isEnabled(), true);

  failCreate = false;
  await page.getByRole("button", { name: "Create budget" }).click();
  await page.waitForURL(accountsPath);
  await ready(page);
  const firstId = accountsPath.exec(new URL(page.url()).pathname)?.[1];
  assert.ok(firstId);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Accounts");
  assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Budget Household");
  assert.equal(await page.evaluate(() => document.title), "Accounts · Household · Bucketeer");

  // The picker is a disclosure: aria-expanded, Escape closes and returns focus, arrows move.
  assert.equal(await picker.getAttribute("aria-expanded"), "false");
  await picker.click();
  assert.equal(await picker.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Household");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "New budget");
  await page.keyboard.press("Escape");
  assert.equal(await picker.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "budget-button");

  // A rejected rename keeps the user's input and does not claim success.
  await page.route("**/api/budgets/*", async (route) => {
    if (route.request().method() === "PUT") {
      await route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Renaming is temporarily unavailable." } } });
    } else {
      await route.continue();
    }
  });
  await picker.click();
  await page.getByRole("button", { name: "Rename budget" }).click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "Household");
  assert.equal(await page.evaluate(() => document.activeElement?.id !== "budget-button"), true, "Focus is in the dialog.");
  await dialog.getByLabel("Name").fill("Family & <budget>");
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.getByRole("alert").filter({ hasText: "Renaming is temporarily unavailable." }).waitFor();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "Family & <budget>");
  assert.equal((await (await fetch(`${url}/api/budgets/${firstId}`)).json() as { name: string }).name, "Household");

  await page.unroute("**/api/budgets/*");
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Budget Family & <budget>");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "budget-button", "Focus returns to the opener.");
  assert.equal(accountsPath.exec(new URL(page.url()).pathname)?.[1], firstId);

  // A second budget opens on its own Accounts page and the picker lists both.
  await picker.click();
  await page.getByRole("button", { name: "New budget" }).click();
  await dialog.getByLabel("Name").fill("Work");
  await dialog.getByRole("button", { name: "Create budget" }).click();
  await dialog.waitFor({ state: "detached" });
  const secondId = accountsPath.exec(new URL(page.url()).pathname)?.[1];
  assert.ok(secondId && secondId !== firstId);
  assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Budget Work");
  await picker.click();
  assert.equal(await page.locator("#budget-list button").count(), 2);
  assert.equal(await page.locator('#budget-list button[aria-current="true"]').textContent(), "Work");
  await page.getByRole("button", { name: "Family & <budget>" }).click();
  await page.waitForURL((address) => address.pathname === `/budgets/${firstId}/accounts`);
  await ready(page);
  assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Budget Family & <budget>");

  // Reload keeps the explicit route.
  await page.reload();
  await ready(page);
  assert.equal(new URL(page.url()).pathname, `/budgets/${firstId}/accounts`);

  // Back and forward follow the history.
  await picker.click();
  await page.getByRole("button", { name: "Work" }).click();
  await page.waitForURL((address) => address.pathname === `/budgets/${secondId}/accounts`);
  await ready(page);
  await page.goBack();
  await page.waitForURL((address) => address.pathname === `/budgets/${firstId}/accounts`);
  await ready(page);
  assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Budget Family & <budget>");

  // A new visit after switching remembers the second budget, even after visiting Settings.
  await page.goForward();
  await ready(page);
  assert.equal(new URL(page.url()).pathname, `/budgets/${secondId}/accounts`);
  await page.goto(url + "/settings");
  await ready(page);
  assert.equal(await page.title(), "Settings · Bucketeer");
  await page.goto(url);
  await ready(page);
  assert.equal(page.url(), `${url}/budgets/${secondId}/buckets`);
  assert.equal(await page.title(), "Buckets · Work · Bucketeer");

  await page.setViewportSize({ width: 375, height: 812 });
  assert.equal(await noHorizontalScroll(page), true);
  assert.deepEqual(foreignRequests, []);
  assert.deepEqual(pageErrors, []);
});

test("an unknown budget shows an error with the picker still usable", { timeout: 30_000 }, async (t) => {
  const { url, page, pageErrors } = await openApp(t);
  const id = await seedBudget(url, "Household");
  await page.goto(`${url}/budgets/missing/accounts`);
  await ready(page);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Budget not found");
  assert.match(await page.getByRole("alert").innerText(), /does not exist/);
  assert.equal(await page.locator("#side-accounts").isVisible(), false);
  const picker = page.locator("#budget-button");
  await picker.click();
  await page.getByRole("button", { name: "Household" }).click();
  await page.waitForURL((address) => address.pathname === `/budgets/${id}/accounts`);
  await ready(page);
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Accounts");
  assert.deepEqual(pageErrors, []);
});

test("a first load without its data asks for it, shows a failure and can try again", { timeout: 30_000 }, async (t) => {
  const { url, page, pageErrors } = await openApp(t);
  await page.route(`${url}/`, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({ response, body: body.replace(/(id="page-data">).*(?=<\/script>)/s, "$1") });
  });
  await page.route("**/api/page/**", (route) => route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Budgets are temporarily unavailable." } } }));
  await page.goto(url);
  await page.getByRole("alert").filter({ hasText: "Budgets are temporarily unavailable." }).waitFor();
  await page.unroute("**/api/page/**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("heading", { level: 1, name: "Start a budget" }).waitFor();
  assert.deepEqual(pageErrors, []);
});

test("a failed load shows an error and can try again", { timeout: 30_000 }, async (t) => {
  const { url, page, pageErrors } = await openApp(t);
  await page.goto(url);
  await ready(page);
  await page.route("**/api/page/**", (route) => route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Budgets are temporarily unavailable." } } }));
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("alert").filter({ hasText: "Budgets are temporarily unavailable." }).waitFor();
  await page.unroute("**/api/page/**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  assert.deepEqual(pageErrors, []);
});

test("a separate browser or a missing remembered budget falls back to the first budget", async (t) => {
  const other = await (await openContext(t)).newPage();
  const { page, url } = await openApp(t);
  const first = await seedBudget(url, "Home");
  const second = await seedBudget(url, "Work");
  await page.goto(`${url}/budgets/${second}/accounts`);
  await ready(page);

  await other.goto(url);
  await ready(other);
  assert.equal(other.url(), `${url}/budgets/${first}/buckets`);

  await page.goto(url);
  await ready(page);
  assert.equal(page.url(), `${url}/budgets/${second}/buckets`);

  // A restore can leave the remembered budget absent from the server's list.
  await page.context().clearCookies();
  await page.context().addCookies([{ name: "bucketeer-budget", value: "missing", url }]);
  await page.goto(url);
  await ready(page);
  assert.equal(page.url(), `${url}/budgets/${first}/buckets`);
});

test("connection Retry on first run keeps the budget name and never repeats Create", async t => {
  const { url, page } = await openApp(t);
  await page.goto(url);
  await ready(page);
  let writes = 0;
  await page.route("**/api/budgets", async route => {
    if (route.request().method() === "GET") return route.continue();
    writes++;
    await route.abort();
  });
  const name = page.getByLabel("Budget name");
  await name.fill("Household");
  await page.getByRole("button", { name: "Create budget" }).click();
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  await ready(page);
  assert.equal(await name.inputValue(), "Household");
  assert.equal(writes, 1);
});

test("a gateway error during the read after a rename leaves Retry outside the closed sheet", async t => {
  const { url, page } = await openApp(t);
  await seedBudget(url, "Old");
  await page.goto(url);
  await ready(page);
  await page.locator("#budget-button").click();
  await page.getByRole("button", { name: "Rename budget" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Name").fill("Renamed");
  await page.route("**/api/page/**", route => route.fulfill({ status: 502, contentType: "text/html", body: "Bad gateway" }), { times: 1 });
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Retry" }).click();
  await ready(page);
  assert.equal(await page.locator("#budget-label").innerText(), "Renamed");
});

test("the HTML carries the page's data, names and all, and a later page needs one request", async t => {
  const { url, page, pageErrors } = await openApp(t);
  const name = "</script><script>alert(1)</script><!--";
  const id = await seedBudget(url, name);
  const reads: string[] = [];
  page.on("request", request => { if (request.url().includes("/api/")) reads.push(new URL(request.url()).pathname); });
  await page.goto(`${url}/budgets/${id}/accounts?month=1999-01`);
  await ready(page);
  assert.equal(await page.locator("#budget-label").innerText(), name);
  assert.equal(page.url(), `${url}/budgets/${id}/accounts`, "A month outside the range leaves the URL.");
  await eventually(() => assert.deepEqual(reads, [`/api/page/budgets/${id}/buckets`], "Only the other tab is read, ahead of its tap."));
  await page.locator("#settings").click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  assert.deepEqual(reads.slice(1), ["/api/page/settings"]);
  assert.deepEqual(pageErrors, []);
});

/** Holds page reads, as a phone's sleeping radio does, until the function it returns is called. */
async function stall(page: Page): Promise<() => void> {
  let resume = () => {};
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/api/page/**", async route => {
    await resumed;
    await route.continue();
  });
  return resume;
}

test("tabs and budgets open while the connection is stalled, then show what changed", async t => {
  const { url, page, pageErrors } = await openApp(t);
  const first = await seedBudget(url, "Home"), second = await seedBudget(url, "Work");
  const read = (path: string) => page.waitForResponse(response => response.url().endsWith(`/api/page${path}`));
  const ahead = [read(`/budgets/${first}/accounts`), read(`/budgets/${second}/buckets`)];
  await page.goto(`${url}/budgets/${first}/buckets`);
  for (const response of await Promise.all(ahead)) await response.finished();
  await ready(page);

  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true }).waitFor({ timeout: 2_000 });
  const label = page.locator("#budget-label");
  let resume = await stall(page);
  for (let round = 0; round < 3; round++) {
    await page.locator("#nav-accounts").click();
    await heading("Accounts");
    await page.locator("#nav-buckets").click();
    await heading("Buckets");
  }
  await page.locator("#budget-button").click();
  await page.locator("#budget-list").getByRole("button", { name: "Work" }).click();
  await eventually(async () => assert.equal(await label.innerText(), "Work"), 2_000);
  await page.locator("#nav-buckets").click();
  assert.equal(await page.locator("#main").evaluate(main => main.classList.contains("waiting")), false);

  // Another device adds a group before the answers arrive.
  await createClient(url).createGroup(second, { name: "Travel" });
  resume();
  await page.getByText("Travel").first().waitFor();
  await ready(page);
  assert.equal(await label.innerText(), "Work");

  // A page never opened has to wait, and says so.
  resume = await stall(page);
  await page.locator("#settings").click();
  await page.locator("#main.waiting").waitFor();
  resume();
  await heading("Settings");
  assert.equal(await page.locator("#main.waiting").count(), 0);
  assert.deepEqual(pageErrors, []);
});

test("reading another budget ahead leaves the last-used budget, and a save discards what was read", async t => {
  const { url, page } = await openApp(t);
  const first = await seedBudget(url, "Home"), second = await seedBudget(url, "Work");
  const ahead = page.waitForResponse(response => response.url().endsWith(`/api/page/budgets/${second}/accounts`));
  await page.goto(`${url}/budgets/${first}/accounts`);
  await (await ahead).finished();
  await page.goto(url);
  await ready(page);
  assert.equal(page.url(), `${url}/budgets/${first}/buckets`);

  await page.locator("#nav-accounts").click();
  await ready(page);
  await page.getByRole("button", { name: "Add account" }).first().click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Name").fill("Everyday");
  await sheet.getByLabel(/starting balance/i).fill("100");
  await sheet.getByRole("button", { name: "Add account" }).click();
  await sheet.waitFor({ state: "detached" });
  // Ready to assign is new, so the Buckets page read before the save must not appear.
  const resume = await stall(page);
  await page.locator("#nav-buckets").click();
  await page.locator("#main.waiting").waitFor();
  assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Accounts");
  resume();
  await page.getByRole("heading", { level: 1, name: "Buckets" }).waitFor();
  assert.match(await page.locator("#main").innerText(), /100/);
});

/** Opens the budget's Accounts page once its Buckets page has been read ahead. */
async function openAhead(page: Page, url: string, id: string): Promise<void> {
  const ahead = page.waitForResponse(response => response.url().endsWith(`/api/page/budgets/${id}/buckets`));
  await page.goto(`${url}/budgets/${id}/accounts`);
  await (await ahead).finished();
  await ready(page);
}

for (const answered of ["before", "after"]) test(`a page in use waits for Retry when the read behind it is answered ${answered} a save is refused`, async t => {
  const { url, page, pageErrors } = await openApp(t);
  const id = await seedBudget(url, "Home");
  const client = createClient(url);
  await client.createGroup(id, { name: "Bills" });
  await client.createGroup(id, { name: "Fun" });
  await openAhead(page, url, id);
  await client.createGroup(id, { name: "Travel" });
  const resume = await stall(page);
  let refuse = () => {};
  const refused = new Promise<void>(resolve => { refuse = resolve; });
  await page.route("**/api/groups/*", async route => {
    await refused;
    await route.continue();
  });
  await page.locator("#nav-buckets").click();
  await page.locator(".more-btn").first().click();
  await page.getByRole("menuitem", { name: "Rename group" }).click();
  const name = page.getByRole("textbox", { name: "Group name" });
  await name.fill("Fun");
  const sent = page.waitForRequest("**/api/groups/*");
  await name.press("Enter");
  await sent;
  const retry = page.getByRole("button", { name: "Retry" });
  if (answered === "before") {
    resume();
    await page.getByText("This page may be out of date.").waitFor({ timeout: 3_000 });
  }
  refuse();
  await page.locator(".rn-err").waitFor();
  await name.fill("Bil");
  resume();
  await retry.waitFor();
  await page.keyboard.type("ls 2");
  assert.equal(await name.inputValue(), "Bills 2");
  await retry.click();
  await page.locator(".bgroup", { hasText: "Travel" }).waitFor();
  assert.equal(await name.inputValue(), "Bills 2");
  assert.deepEqual(pageErrors, []);
});

test("a page shown from memory keeps its rename when the read behind it fails, and Retry catches up", async t => {
  const { url, page } = await openApp(t);
  const id = await seedBudget(url, "Home");
  const client = createClient(url);
  await client.createGroup(id, { name: "Bills" });
  await openAhead(page, url, id);
  await client.createGroup(id, { name: "Travel" });
  let fail = () => {};
  const failing = new Promise<void>(resolve => { fail = resolve; });
  await page.route("**/api/page/**", async route => {
    await failing;
    await route.fulfill({ status: 500, json: { error: { code: "internal_error", message: "Something broke." } } });
  }, { times: 1 });
  await page.locator("#nav-buckets").click();
  await page.locator(".more-btn").first().click();
  await page.getByRole("menuitem", { name: "Rename group" }).click();
  const name = page.getByRole("textbox", { name: "Group name" });
  await name.fill("Bills 2");
  fail();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(await name.inputValue(), "Bills 2");
  await page.getByRole("button", { name: "Retry" }).click();
  await page.locator(".bgroup", { hasText: "Travel" }).waitFor();
  assert.equal(await name.inputValue(), "Bills 2");
});

test("a page shown from memory moves to the new month when midnight passed since it was read", async t => {
  const { url, page } = await openApp(t);
  const id = await seedBudget(url, "Home");
  await openAhead(page, url, id);
  await page.route("**/api/page/**", async route => {
    const response = await route.fetch();
    const next = await response.json() as Extract<ServerPage, { kind: "buckets" }>;
    next.month = next.range.current = next.range.last = next.view.summary.month = "2099-01";
    next.budgets[0]!.name = next.budget.name = "House";
    await route.fulfill({ response, json: next });
  });
  await page.locator("#nav-buckets").click();
  await page.getByText("January 2099").first().waitFor();
  assert.equal(await page.locator("#budget-label").innerText(), "House");
});

test("a read behind the page that fails after a save went through says nothing", async t => {
  const { url, page } = await openApp(t);
  const id = await seedBudget(url, "Home");
  await createClient(url).createGroup(id, { name: "Bills" });
  await openAhead(page, url, id);
  let abort = () => {};
  await page.route("**/api/page/**", async route => {
    await new Promise<void>(resolve => { abort = resolve; });
    await route.abort();
  }, { times: 1 });
  await page.locator("#nav-buckets").click();
  await page.locator(".more-btn").first().click();
  await page.getByRole("menuitem", { name: "Rename group" }).click();
  const name = page.getByRole("textbox", { name: "Group name" });
  await name.fill("House");
  await name.press("Enter");
  await page.locator(".bgroup", { hasText: "House" }).waitFor();
  abort();
  await ready(page);
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
});

for (const known of [true, false]) test(`ticks that land after leaving the register reach ${known ? "a page shown from memory" : "a page read before them"}`, async t => {
  const { url, page } = await openApp(t);
  const id = await seedBudget(url, "Home");
  const client = createClient(url);
  const account = await client.createAccount(id, { name: "Everyday", type: "checking", startingBalance: 100_000 });
  for (const payee of ["Pay", "Bonus"]) await client.addTransaction(account.id, { amount: 20_000, category: { kind: "income" }, payee });
  await page.goto(`${url}/budgets/${id}/accounts/${account.id}`);
  await ready(page);
  let save = () => {};
  const saving = new Promise<void>(resolve => { save = resolve; });
  await page.route("**/api/transactions/*", async route => {
    if (route.request().method() === "PATCH") await saving;
    await route.continue();
  });
  const sent = page.waitForRequest(request => request.method() === "PATCH");
  // The second tick waits for the first, so it is sent only after leaving.
  for (const payee of ["Pay", "Bonus"]) await page.locator(".rrow", { hasText: payee }).getByRole("checkbox", { name: "Cleared" }).click();
  await sent;
  const read = page.waitForResponse(response => response.url().endsWith(`/api/page/budgets/${id}/accounts`));
  if (known) {
    await page.locator("#nav-buckets").click();
    await (await read).finished();
  }
  await page.locator("#nav-accounts").click();
  await page.getByText("Uncleared 2").first().waitFor();
  save();
  await page.getByText("Uncleared 0").first().waitFor({ timeout: 5_000 });
});

test("an edit checked, saved and undone after leaving the register shows on the page opened since", async t => {
  const { url, page } = await openApp(t);
  const id = await seedBudget(url, "Home");
  const client = createClient(url);
  const account = await client.createAccount(id, { name: "Everyday", type: "checking", startingBalance: 100_000 });
  await client.addTransaction(account.id, { amount: 20_000, category: { kind: "income" }, payee: "Pay" });
  await page.goto(`${url}/budgets/${id}/accounts/${account.id}`);
  await ready(page);
  let check = () => {};
  const checking = new Promise<void>(resolve => { check = resolve; });
  await page.route("**/api/transactions/*/preview", async route => {
    await checking;
    await route.continue();
  });
  await page.locator(".rrow", { hasText: "Pay" }).click();
  const editor = page.locator("form.edit");
  await editor.getByLabel("Amount").fill("500");
  const sent = page.waitForRequest("**/api/transactions/*/preview");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await sent;
  await page.locator("#nav-accounts").click();
  await page.getByRole("heading", { level: 1, name: "Accounts" }).waitFor();
  const total = page.locator("#main").getByText("1,500.00");
  assert.equal(await total.count(), 0);
  check();
  await total.first().waitFor({ timeout: 5_000 });
  await page.locator("#snack").getByRole("button", { name: "Undo" }).click();
  await total.first().waitFor({ state: "detached", timeout: 5_000 });
  assert.ok(await page.locator("#main").getByText("1,200.00").count());
});
