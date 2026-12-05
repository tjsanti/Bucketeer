import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../../src/client.js";
import { noHorizontalScroll, openApp, ready } from "./harness.js";
import { assertFullText } from "./text-layout.js";

test("long names and transaction details stay readable across pages, pickers and dialogs", { timeout: 120_000 }, async (t) => {
  const { page, url, pageErrors } = await openApp(t, { touch: true, width: 320, height: 900 });
  const client = createClient(url);
  const budgetName = "Household budget for everyday expenses and longer term plans";
  const accountName = "Everyday checking for household bills, family purchases and annual expenses";
  const groupName = "EverydayHouseholdExpensesAndAnnualCommitmentsWithoutShortening".slice(0, 60);
  const bucketName = "Supercalifragilisticexpialidocious".repeat(2).slice(0, 60);
  const payee = "Northwind Logistics Payroll Direct Deposit including warehouse overtime and the annual performance bonus";
  const memo = "InvoiceReferenceWithoutSpaces".repeat(18).slice(0, 500);
  const budget = await client.createBudget({ name: budgetName });
  const { current: month, last, today } = await client.monthRange(budget.id);
  const account = await client.createAccount(budget.id, { name: accountName, type: "checking", startingBalance: 1_000_000, startingDate: today });
  const bucket = await client.createBucket(budget.id, { name: bucketName, newGroupName: groupName, type: "recurring", amount: 60_000 });
  await client.createBucket(budget.id, { name: "Long term household goal", groupId: bucket.groupId!, type: "goal", amount: 250_000_000, goalMonth: last });
  await client.assign(bucket.id, { month, amount: 10_000 });
  await client.addTransaction(account.id, { payee, memo, amount: -1_234, category: { kind: "bucket", bucketId: bucket.id } });

  for (const width of [320, 390, 761, 1280]) {
    await t.test(`${width}px: full text survives navigation and opening controls`, async () => {
      const open = async (route: string) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${url}/budgets/${budget.id}/${route}`);
        await ready(page);
        await page.evaluate(() => document.fonts.ready);
      };
      await open("buckets");
      assert.equal(await page.locator(".bs-name").textContent(), budgetName);
      await assertFullText(page.locator("#budget-button"), `${width}px: budget switch`);
      await assertFullText(page.locator(".bgroup .gcell"), `${width}px: group names`);
      assert.equal(await page.locator(".bgroup .gcell").getAttribute("aria-colspan"), width > 760 ? "2" : null);
      await assertFullText(page.locator(".brow .bname, .brow .det"), `${width}px: bucket names and details`);
      await assertFullText(page.locator(".brow .spent, .brow .avail"), `${width}px: Spent and Available`);
      await assertFullText(page.locator(".atable .payee"), `${width}px: Recent activity payee`);
      if (width >= 1140) await assertFullText(page.locator(".acct-list .row"), `${width}px: sidebar account`);
      assert.equal(await noHorizontalScroll(page), true);

      if (width > 760) {
        const groupBox = (await page.locator(".bgroup .gcell").boundingBox())!;
        const nameBox = (await page.locator(".brow .bname").first().boundingBox())!;
        assert.ok(groupBox.width > nameBox.width, `${width}px: group names use the free detail column`);
        const pill = page.locator(".brow", { hasText: bucketName }).getByRole("textbox");
        await pill.fill("-200");
        const refusal = page.locator(".pnote");
        await refusal.waitFor();
        await assertFullText(refusal, `${width}px: full refusal message`);
        const noteBox = (await refusal.boundingBox())!;
        const inputBox = (await pill.boundingBox())!;
        assert.ok(noteBox.x + noteBox.width < inputBox.x, `${width}px: refusal stays clear of the input`);
        await pill.press("Escape");
      }

      await page.getByRole("button", { name: "Make it rain", exact: true }).click();
      await page.locator(".rain-fills li").first().waitFor();
      await assertFullText(page.locator(".rain-fills li"), `${width}px: rain preview bucket names`);
      await page.getByRole("button", { name: "Close", exact: true }).click();

      await page.locator(".brow", { hasText: bucketName }).locator(".name-btn").click();
      if (width <= 760) {
        await assertFullText(page.locator(".sheet-head"), `${width}px: bucket sheet title`);
        await assertFullText(page.locator(".sheet-fig"), `${width}px: bucket sheet figures`);
        const lines = await page.locator(".sheet-fig .big").evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getClientRects().length;
        });
        assert.equal(lines, 1, `${width}px: Available stays whole beside its details`);
        await assertFullText(page.locator(".sheet-footer .btn-primary"), `${width}px: full action label`);
        await page.getByRole("button", { name: `Edit ${bucketName}`, exact: true }).click();
      }
      const groupPicker = page.getByRole("combobox", { name: "Group", exact: true });
      await assertFullText(groupPicker, `${width}px: selected group`);
      await groupPicker.click();
      await assertFullText(page.locator(".lb-opt"), `${width}px: group options`);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Close", exact: true }).click();

      await open("accounts");
      await assertFullText(page.locator(".otable tbody th"), `${width}px: account name`);
      await assertFullText(page.locator(".atable .payee"), `${width}px: Accounts activity`);
      if (width > 760) await assertFullText(page.locator(".atable .cat, .atable .acct"), `${width}px: category and account details`);
      assert.equal(await noHorizontalScroll(page), true);

      await open(`accounts/${account.id}`);
      await assertFullText(page.locator(".page-row"), `${width}px: account heading`);
      await assertFullText(page.locator(".reg .rrow .payee"), `${width}px: register payee and phone details`);
      await assertFullText(page.locator(".reg .rrow .amt, .reg .rrow .bal"), `${width}px: register amounts and balances`);
      if (width > 760) {
        assert.equal(await page.locator(".reg .rrow .memo").textContent(), memo);
        await assertFullText(page.locator(".reg .rrow .cat, .reg .rrow .memo"), `${width}px: register category and memo`);
        await page.locator("form.entry").getByRole("combobox", { name: "Category" }).click();
      } else {
        await page.getByRole("button", { name: "New transaction", exact: true }).click();
        await page.getByRole("combobox", { name: "Category" }).click();
      }
      await assertFullText(page.getByRole("listbox", { name: "Categories" }).locator(".opt"), `${width}px: category options`);
      assert.equal(await noHorizontalScroll(page), true);
    });
  }
  assert.deepEqual(pageErrors, []);
});
