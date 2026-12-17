import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator, Page } from "playwright-core";
import { createClient } from "../../src/client.js";
import { MAX_BUCKET_NAME_LENGTH } from "../../src/core/buckets.js";
import { noHorizontalScroll, openApp, ready, seedBudget } from "./harness.js";
import { seedRichBudget } from "./seed.js";
import { assertFullText } from "./text-layout.js";

// Below 1140px the sidebar becomes the phone's top bar, but the pages stay desktop down to 761px. Without touch the
// narrowest desktop width checked is 780: headless WebKit evaluates media queries without its 10px scrollbar, so
// 761–770 is a phone there. Touch emulation hides the scrollbar, so a touch test can check each side of 761 and 1140.
const topBarWidths = [780, 800, 1024, 1120];
const sidebarWidths = [1160, 1280];
const phoneWidths = [320, 340, 360, 375, 390, 430, 600, 760];
const touchWidths = [...phoneWidths, 761, 780, 1139, 1140, 1160, 1280];

const MINUS = "−";

const box = async (locator: Locator) => (await locator.boundingBox())!;

/** Opens `url` in a window of `size` and waits for the route and its fonts, so text measures at its final width. */
async function openAt(page: Page, url: string, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.goto(url);
  await ready(page);
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Each cell's text (measured over its text node, not the cell) against the cell's content box: a label that
 * overflows its cell overlaps the next one or is cut off by the card.
 */
const textBoxes = (cells: Locator) => cells.evaluateAll((nodes) => nodes.map((cell) => {
  const range = document.createRange();
  range.selectNodeContents(cell.firstChild!);
  const text = range.getBoundingClientRect();
  const style = getComputedStyle(cell);
  const outer = cell.getBoundingClientRect();
  return {
    text: cell.textContent ?? "", left: text.left, right: text.right, lines: range.getClientRects().length,
    start: outer.left + parseFloat(style.paddingLeft), end: outer.right - parseFloat(style.paddingRight),
  };
}));

/** How wide an input's value is in the input's own font, and the room its content box has for it. */
const valueRoom = (input: Locator) => input.evaluate((node: HTMLInputElement) => {
  const style = getComputedStyle(node);
  const context = document.createElement("canvas").getContext("2d")!;
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const px = (value: string) => parseFloat(value) || 0;
  const room = node.getBoundingClientRect().width - px(style.borderLeftWidth) - px(style.borderRightWidth) - px(style.paddingLeft) - px(style.paddingRight);
  return { value: node.value, text: context.measureText(node.value).width, room };
});

async function assertShowsValue(input: Locator, where: string): Promise<void> {
  const { value, text, room } = await valueRoom(input);
  assert.ok(text <= room + 1, `${where}: "${value}" needs ${text.toFixed(1)}px but its field has ${room.toFixed(1)}px`);
}

async function assertTextFits(cells: Locator, where: string): Promise<void> {
  for (const cell of await textBoxes(cells)) {
    assert.ok(cell.lines === 1 && cell.left >= cell.start - 1 && cell.right <= cell.end + 1,
      `${where}: "${cell.text}" runs ${cell.left.toFixed(1)}–${cell.right.toFixed(1)} in a cell with room for ${cell.start.toFixed(1)}–${cell.end.toFixed(1)} (${cell.lines} line(s))`);
  }
}

/** A date in the browser's zone, which the test machine shares with the server, `daysAgo` before today. */
function localDate(daysAgo = 0): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
}
const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
// Up to six days back stays inside this month, which the register shows, and sorts no later than today.
const earlier = iso(localDate(Math.min(6, new Date().getDate() - 1)));

/** This month, or one `ahead` of it, as YYYY-MM in the browser's zone. */
function monthKey(ahead = 0): string {
  const now = new Date();
  return iso(new Date(now.getFullYear(), now.getMonth() + ahead, 1)).slice(0, 7);
}

async function post(url: string, path: string, body: unknown, status = 201): Promise<{ id: string }> {
  const response = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, status, await response.clone().text());
  return (await response.json()) as { id: string };
}

/** Everyday Checking with a split, seven-figure savings, and a card owing six figures; Everyday holds Groceries and Phone & internet. */
async function household(url: string) {
  const budgetId = await seedBudget(url, "Household");
  const account = (name: string, type: string, startingBalance: number) =>
    post(url, `/api/budgets/${budgetId}/accounts`, { name, type, startingBalance, startingDate: `${monthKey()}-01` });
  const checking = await account("Everyday Checking", "checking", 245_000);
  const savings = await account("Rainy Day Savings", "savings", 123_656_789);
  const card = await account("Visa", "credit-card", -12_340_178);
  const everyday = await post(url, `/api/budgets/${budgetId}/groups`, { name: "Everyday" });
  const groceries = await post(url, `/api/budgets/${budgetId}/buckets`, { name: "Groceries", groupId: everyday.id, type: "plain", colour: "green" });
  const phone = await post(url, `/api/budgets/${budgetId}/buckets`, { name: "Phone & internet", groupId: everyday.id, type: "plain", colour: "sky" });
  const add = (accountId: string, body: object) => post(url, `/api/accounts/${accountId}/transactions`, body);
  await add(checking.id, { date: earlier, payee: "Acme Payroll", memo: "Salary", amount: 320_000, category: { kind: "income" } });
  await add(checking.id, { date: earlier, payee: "Corner Bakery", memo: "Bread", amount: -1_250, category: { kind: "bucket", bucketId: groceries.id } });
  await add(checking.id, { payee: "Megamart", memo: "Big shop", amount: -12_640, category: { kind: "split", lines: [
    { bucketId: groceries.id, amount: -8_640, memo: "" }, { bucketId: phone.id, amount: -4_000, memo: "Charger" },
  ] } });
  await add(card.id, { date: earlier, payee: "Telco", memo: "Mobile plan", amount: -6_500, category: { kind: "bucket", bucketId: phone.id } });
  await add(savings.id, { payee: "Card payment", amount: -200_000, category: { kind: "transfer", accountId: card.id } });
  return { budgetId, checking, savings, card };
}

test("from 800 to 1280px the register keeps its desktop entry row, under a top bar below 1140px and beside the sidebar from 1140px", { timeout: 120_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId, checking, savings, card } = await household(app.url);
  const registerOf = (account: { id: string }) => `${app.url}/budgets/${budgetId}/accounts/${account.id}`;
  const open = (account: { id: string }, width: number) => openAt(page, registerOf(account), { width, height: 900 });

  for (const width of [...topBarWidths, ...sidebarWidths]) {
    const topBar = width < 1140;
    await t.test(`${width}px: the sidebar ${topBar ? "is a top bar over" : "stays beside"} the desktop register`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await open(checking, width);
      const brand = await box(page.locator(".wordmark"));
      const picker = await box(page.locator("#budget-button"));
      const toggle = await box(page.locator("#theme-toggle"));
      const buckets = await box(page.locator("#nav-buckets"));
      const accounts = await box(page.locator("#nav-accounts"));
      const main = await box(page.locator("#main"));
      if (topBar) {
        // Brand, picker and theme toggle across the top, then the two nav links side by side; no account list.
        assert.equal(await page.locator("#side-accounts").isVisible(), false, `${where} the account list is hidden`);
        for (const [name, item] of [["picker", picker], ["toggle", toggle]] as const) {
          assert.ok(Math.abs(item.y + item.height / 2 - (brand.y + brand.height / 2)) <= 1, `${where} the ${name} shares the brand's row`);
        }
        assert.ok(brand.x + brand.width <= picker.x && picker.x + picker.width <= toggle.x, `${where} brand, picker and toggle sit left to right`);
        assert.ok(Math.abs(buckets.y - accounts.y) <= 1 && buckets.x + buckets.width <= accounts.x, `${where} the nav links share one row`);
        assert.ok(Math.max(brand.y + brand.height, picker.y + picker.height, toggle.y + toggle.height) <= buckets.y, `${where} the nav sits under the top row`);
        assert.ok(main.y >= buckets.y + buckets.height, `${where} the page starts under the top bar`);
      } else {
        // The 252px sidebar: brand and toggle, picker, the nav links stacked, then the account list.
        const side = await box(page.locator(".side"));
        assert.ok(side.x === 0 && side.width === 252, `${where} the sidebar is ${side.width}px wide`);
        assert.ok(main.x >= side.width, `${where} the page sits beside the sidebar`);
        assert.ok(accounts.y >= buckets.y + buckets.height, `${where} the nav links stack`);
        assert.equal(await page.locator("#side-accounts").isVisible(), true, `${where} the account list shows`);
        assert.deepEqual(await page.locator("#side-list li.row .an").allInnerTexts(), ["Everyday Checking", "Rainy Day Savings", "Visa"]);
      }
      // The page itself stays desktop: the inline entry row, not the phone's New transaction bar.
      assert.equal(await page.locator("form.entry").isVisible(), true, `${where} the entry row shows`);
      assert.equal(await page.getByRole("button", { name: "New transaction" }).isVisible(), false, `${where} there is no New transaction bar`);
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });

    await t.test(`${width}px: the register's headers, entry fields, split line and balances show in full`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await open(checking, width);
      const register = page.getByRole("table", { name: "Everyday Checking register" });
      if (topBar) assert.equal((await box(register)).x, 24, `${where} the register has a 24px gutter`);
      const headers = register.getByRole("columnheader");
      assert.deepEqual(await headers.allInnerTexts(), ["Cleared", "Date", "Payee", "Category", "Memo", "Amount", "Balance"]);
      await assertTextFits(headers, `${where} the header`);
      const labels = await textBoxes(headers);
      for (const [index, label] of labels.slice(0, -1).entries()) {
        assert.ok(label.right <= labels[index + 1]!.left + 1, `${where}: "${label.text}" overlaps "${labels[index + 1]!.text}"`);
      }

      // Everyday values show whole in the entry row; Groceries carries its dot and the chevron.
      const entry = page.locator("form.entry");
      const payee = entry.getByLabel("Payee");
      const category = entry.getByRole("combobox", { name: "Category" });
      const memo = entry.getByLabel("Memo");
      await payee.fill("Superstore");
      await category.click();
      await page.getByRole("listbox", { name: "Categories" }).getByRole("option", { name: /^Groceries/ }).click();
      assert.equal(await category.inputValue(), "Groceries");
      await memo.fill("Weekly shop");
      for (const [name, field] of [["Payee", payee], ["Category", category], ["Memo", memo]] as const) {
        // Below 800px Memo is a few pixels short of "Weekly shop" and scrolls it: the accepted cost of a whole Payee and Category.
        if (name === "Memo" && width < 800) continue;
        await assertShowsValue(field, `${where} the entry row's ${name}`);
      }

      // So does a split line's bucket when the split is edited in place.
      await register.locator(".rrow", { hasText: "Megamart" }).click();
      const line = page.locator("form.edit").getByRole("group", { name: "Split lines" }).getByRole("combobox", { name: "Split line 1 bucket" });
      assert.equal(await line.inputValue(), "Groceries");
      await assertShowsValue(line, `${where} the split line's bucket`);

      // Seven-figure savings and a card owing six figures keep their whole running balance in the column.
      for (const [account, balances] of [[savings, ["1,234,567.89"]], [card, [`${MINUS}121,466.78`, `${MINUS}123,466.78`]]] as const) {
        await open(account, width);
        const cells = page.locator(".reg .rrow .c.bal");
        assert.deepEqual(await cells.allInnerTexts(), balances);
        await assertTextFits(cells, `${where} the Balance column`);
      }
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

/**
 * The measured Buckets case: four accounts opened this month, one paycheque, and Fixed, Everyday and Goals with
 * recurring, goal and plain buckets. Ready to assign is $12,513.35; Income $2,412.00, Assigned $6,928.06, Spent $1,977.02.
 */
async function bucketsHousehold(url: string) {
  const budgetId = await seedBudget(url, "Household");
  const month = monthKey();
  const first = `${month}-01`;
  const account = (name: string, type: string, startingBalance: number) =>
    post(url, `/api/budgets/${budgetId}/accounts`, { name, type, startingBalance, startingDate: first });
  const checking = await account("Everyday Checking", "checking", 482_150);
  const savings = await account("High-Interest Savings", "savings", 1_250_000);
  const card = await account("Visa", "credit-card", -41_209);
  await account("Cash", "cash", 12_000);
  const groups: Record<string, string> = {};
  for (const name of ["Fixed", "Everyday", "Goals"]) groups[name] = (await post(url, `/api/budgets/${budgetId}/groups`, { name })).id;
  const buckets: Record<string, string> = {};
  for (const [group, name, fields] of [
    ["Fixed", "Rent", { colour: "blue", type: "recurring", amount: 165_000 }],
    ["Fixed", "Phone & internet", { colour: "plum", type: "recurring", amount: 11_500 }],
    ["Everyday", "Groceries", { colour: "green", type: "recurring", amount: 60_000 }],
    ["Everyday", "Dining out", { colour: "rose", type: "recurring", amount: 15_000 }],
    ["Everyday", "Household supplies & toiletries", { colour: "sun", type: "recurring", amount: 8_000 }],
    ["Goals", "Vacation", { colour: "teal", type: "goal", amount: 300_000, goalMonth: monthKey(9) }],
    ["Goals", "Emergency fund", { colour: "denim", type: "goal", amount: 1_000_000, goalMonth: monthKey(14) }],
    ["Goals", "Gifts", { colour: "peach", type: "plain" }],
  ] as const) buckets[name] = (await post(url, `/api/budgets/${budgetId}/buckets`, { name, groupId: groups[group], ...fields })).id;
  const add = (accountId: string, body: object) => post(url, `/api/accounts/${accountId}/transactions`, { date: first, ...body });
  const spend = (bucket: string) => ({ kind: "bucket", bucketId: buckets[bucket] });
  await add(checking.id, { payee: "Employer Payroll", memo: "Paycheque", amount: 241_200, category: { kind: "income" } });
  for (const [bucket, amount] of [["Rent", 165_000], ["Phone & internet", 11_500], ["Groceries", 18_653], ["Dining out", 5_000],
    ["Vacation", 124_000], ["Emergency fund", 350_000], ["Gifts", 18_653]] as const) {
    await post(url, `/api/buckets/${buckets[bucket]}/assign`, { month, amount }, 200);
  }
  await add(checking.id, { payee: "Parkview Apartments", amount: -165_000, category: spend("Rent") });
  await add(checking.id, { payee: "Telco", amount: -11_412, category: spend("Phone & internet") });
  await add(checking.id, { payee: "Superstore", amount: -8_000, category: { kind: "split", lines: [
    { bucketId: buckets.Groceries, amount: -7_000, memo: "" }, { bucketId: buckets["Household supplies & toiletries"], amount: -1_000, memo: "" },
  ] } });
  await add(checking.id, { payee: "Rainy day", amount: -50_000, category: { kind: "transfer", accountId: savings.id } });
  await add(card.id, { payee: "Noodle Bar", amount: -12_040, category: spend("Dining out") });
  await add(checking.id, { payee: "Corner Bakery", amount: -1_250, category: spend("Groceries") });
  return { budgetId };
}

type Rect = { x: number; y: number; width: number; height: number };
const inside = (inner: Rect, outer: Rect) => inner.x >= outer.x - 1 && inner.y >= outer.y - 1
  && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1;
const apart = (a: Rect, b: Rect) => a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1;

/**
 * A money figure's text (all of it, cents included) against the content box of the cell it sits in, and whether
 * it is on one line: its box is one line-height tall, not two.
 */
const figureFit = (figure: Locator, cell: string) => figure.evaluate((node, cell) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  const text = range.getBoundingClientRect();
  const own = getComputedStyle(node);
  const holder = node.closest(cell)!;
  const style = getComputedStyle(holder);
  const outer = holder.getBoundingClientRect();
  return {
    text: (node.textContent ?? "").trim(), rect: { x: text.left, y: text.top, width: text.width, height: text.height },
    oneLine: node.getBoundingClientRect().height < (parseFloat(own.lineHeight) || parseFloat(own.fontSize) * 1.2) * 1.5,
    // Inside the cell's border (a stat's divider) and padding.
    room: {
      x: outer.left + holder.clientLeft + parseFloat(style.paddingLeft), y: outer.top + holder.clientTop + parseFloat(style.paddingTop),
      width: holder.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: holder.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    },
  };
}, cell);

async function assertFigureFits(figure: Locator, cell: string, where: string): Promise<Rect> {
  const fit = await figureFit(figure, cell);
  assert.ok(fit.oneLine, `${where}: "${fit.text}" is on one line`);
  assert.ok(fit.rect.x >= fit.room.x - 1 && fit.rect.x + fit.rect.width <= fit.room.x + fit.room.width + 1,
    `${where}: "${fit.text}" runs ${fit.rect.x.toFixed(1)}–${(fit.rect.x + fit.rect.width).toFixed(1)} in a cell with room for ${fit.room.x.toFixed(1)}–${(fit.room.x + fit.room.width).toFixed(1)}`);
  return fit.rect;
}

const summaryStrip = (page: Page) => page.getByRole("region", { name: "Month summary" });

/**
 * Ready to assign above Income, Assigned and Spent (`stacked`), or all four in one row; every figure on one line
 * inside its cell; Make it rain inside Ready to assign, clear of its figure.
 */
async function assertSummaryStrip(page: Page, stacked: boolean, where: string): Promise<void> {
  const strip = summaryStrip(page);
  const stripBox = await box(strip);
  const ready = await box(strip.locator(".ready"));
  const stats = await Promise.all([0, 1, 2].map((index) => box(strip.locator(".stat").nth(index))));
  const sameTop = (a: Rect, b: Rect) => Math.abs(a.y - b.y) <= 1;
  if (stacked) {
    assert.ok(Math.abs(ready.x - stripBox.x) <= 1 && Math.abs(ready.width - stripBox.width) <= 1,
      `${where}: Ready to assign spans the ${stripBox.width.toFixed(0)}px strip (it is ${ready.width.toFixed(0)}px)`);
    for (const stat of stats) assert.ok(stat.y >= ready.y + ready.height - 1, `${where}: the stats sit under Ready to assign`);
    assert.ok(sameTop(stats[0]!, stats[1]!) && sameTop(stats[1]!, stats[2]!), `${where}: Income, Assigned and Spent share a row`);
  } else {
    for (const stat of stats) assert.ok(sameTop(ready, stat), `${where}: Ready to assign and the stats share one row in the ${stripBox.width.toFixed(0)}px strip`);
    assert.ok(ready.x + ready.width <= stats[0]!.x + 1, `${where}: Ready to assign comes first`);
  }
  for (const [index, stat] of stats.slice(0, -1).entries()) assert.ok(stat.x + stat.width <= stats[index + 1]!.x + 1, `${where}: the stats sit left to right`);

  const figure = await assertFigureFits(strip.locator(".ready-figure"), ".ready", `${where} Ready to assign`);
  for (const index of [0, 1, 2]) await assertFigureFits(strip.locator(".stat .figure").nth(index), ".stat", `${where} a stat`);
  const button = await box(strip.getByRole("button", { name: "Make it rain" }));
  assert.ok(inside(button, ready) && inside(button, stripBox), `${where}: Make it rain sits inside Ready to assign and the strip`);
  assert.ok(apart(button, figure), `${where}: Make it rain is clear of the figure`);
}

/** Each group row's name and count (their text, not their boxes) against each other and the room before the group's menu button. */
const groupLabels = (page: Page) => page.locator(".btable .bgroup .gcell").evaluateAll((cells) => cells.map((cell) => {
  const textOf = (node: Element) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect();
  };
  const name = cell.querySelector(".gname")!;
  const count = cell.querySelector(".gcount")!;
  const nameText = textOf(name);
  const countText = textOf(count);
  return {
    name: name.textContent ?? "", count: count.textContent ?? "",
    nameRight: nameText.right, nameRoom: name.getBoundingClientRect().right, countLeft: countText.left, countRight: countText.right,
    end: cell.querySelector(".more-btn")!.getBoundingClientRect().left,
  };
}));

/**
 * The ancestors whose overflow clipping cuts into `node`'s box or its text, nearest first; the window, less any
 * scrollbar beside the page, counts as one.
 */
const clippedBy = (node: Locator) => node.evaluate((note) => {
  const range = document.createRange();
  range.selectNodeContents(note);
  const rects = [note.getBoundingClientRect(), range.getBoundingClientRect()];
  const left = Math.min(...rects.map((rect) => rect.left)), right = Math.max(...rects.map((rect) => rect.right));
  const top = Math.min(...rects.map((rect) => rect.top)), bottom = Math.max(...rects.map((rect) => rect.bottom));
  const cuts: string[] = [];
  for (let ancestor = note.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const clip = ancestor.getBoundingClientRect();
    if (left < clip.left - 1 || right > clip.right + 1 || top < clip.top - 1 || bottom > clip.bottom + 1) {
      cuts.push(`.${[...ancestor.classList].join(".") || ancestor.tagName.toLowerCase()} (${clip.left.toFixed(0)}–${clip.right.toFixed(0)} against ${left.toFixed(0)}–${right.toFixed(0)})`);
    }
  }
  const windowWidth = document.documentElement.clientWidth;
  if (left < -1 || right > windowWidth + 1) cuts.push(`the window (0–${windowWidth} against ${left.toFixed(0)}–${right.toFixed(0)})`);
  return cuts;
});

/** A goal's two lines (the bar's, then the month's share): where each sits, whether it is one line, and whether it is cut short. */
const goalLines = (row: Locator) => row.evaluate((node) => {
  const lineOf = (line: Element) => {
    const rect = line.getBoundingClientRect();
    const style = getComputedStyle(line);
    return {
      text: (line.textContent ?? "").trim(), top: rect.top, bottom: rect.bottom, right: rect.right,
      clipped: line.scrollWidth > line.clientWidth + 1, need: line.scrollWidth, room: line.clientWidth,
      oneLine: rect.height < (parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5) * 1.5,
    };
  };
  const rect = node.getBoundingClientRect();
  return { goal: lineOf(node.querySelector(".goal")!), share: lineOf(node.querySelector(".monthly-line")!), bottom: rect.bottom, right: rect.right };
});

test("from 800 to 1280px the Buckets page's summary strip and table keep every figure, label and note whole", { timeout: 180_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId } = await bucketsHousehold(app.url);
  const open = (width: number) => openAt(page, `${app.url}/budgets/${budgetId}/buckets`, { width, height: 900 });
  // The strip is under 900px wide at 800 (752px under the top bar) and at 1160 (828px beside the sidebar).
  const stackedAt = new Set([780, 800, 1160]);

  for (const width of [...topBarWidths, ...sidebarWidths]) {
    const stacked = stackedAt.has(width);
    await t.test(`${width}px: the summary strip ${stacked ? "puts Ready to assign above the stats" : "sits in one row"}, and no figure breaks`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await open(width);
      const strip = summaryStrip(page);
      assert.equal((await strip.locator(".ready-figure").innerText()).replace(/\s+/g, ""), "$12,513.35");
      assert.deepEqual((await strip.locator(".stat .figure").allInnerTexts()).map((text) => text.trim()), ["$2,412.00", "$6,928.06", "$1,977.02"]);
      await assertSummaryStrip(page, stacked, where);
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });

    await t.test(`${width}px: the buckets table's headers, group rows, goals and add/take note show in full`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await open(width);
      const grid = page.getByRole("table", { name: "Buckets" });
      const headers = grid.getByRole("columnheader");
      assert.deepEqual(await headers.allInnerTexts(), ["Bucket", "Target or goal", "Spent", "Add / take", "Available"]);
      await assertTextFits(headers, `${where} the header`);
      const labels = await textBoxes(headers);
      for (const [index, label] of labels.slice(0, -1).entries()) {
        assert.ok(label.right <= labels[index + 1]!.left + 1, `${where}: "${label.text}" overlaps "${labels[index + 1]!.text}"`);
      }

      // Group names whole, then their counts, then the menu button.
      const groups = await groupLabels(page);
      assert.deepEqual(groups.map((group) => [group.name, group.count]), [["Fixed", "2"], ["Everyday", "3"], ["Goals", "3"]]);
      for (const group of groups) {
        assert.ok(group.nameRight <= group.nameRoom + 1, `${where}: "${group.name}" needs ${group.nameRight.toFixed(1)} but is cut at ${group.nameRoom.toFixed(1)}`);
        assert.ok(group.nameRight <= group.countLeft + 1 && group.countRight <= group.end + 1, `${where}: ${group.name}'s count overlaps its name or menu button`);
      }

      // Goals keep their full detail above the month's share, growing the row when either needs to wrap.
      for (const name of ["Vacation", "Emergency fund"]) {
        const lines = await goalLines(grid.locator(".brow", { hasText: name }));
        assert.ok(lines.share.top >= lines.goal.bottom - 0.5, `${where}: ${name}'s share sits under its bar`);
        for (const [which, line] of [["bar", lines.goal], ["share", lines.share]] as const) {
          assert.ok(!line.clipped, `${where}: ${name}'s ${which} line "${line.text}" needs ${line.need}px but has ${line.room}px`);
          assert.ok(line.bottom <= lines.bottom + 0.5 && line.right <= lines.right + 0.5, `${where}: ${name}'s ${which} line stays inside its row`);
        }
        await assertFullText(grid.locator(".brow", { hasText: name }).locator(".det"), `${where}: ${name}'s full detail`);
      }

      // Every bucket keeps its Spent figure and its pill.
      const rows = grid.locator(".brow");
      assert.equal(await rows.count(), 8);
      for (const row of await rows.all()) {
        assert.equal(await row.locator(".c.spent").isVisible(), true, `${where}: a bucket shows Spent`);
        assert.equal(await row.getByRole("textbox", { name: /^Add to or take from / }).isVisible(), true, `${where}: a bucket has its pill`);
      }

      // Too much for Ready to assign: the note beside the pill shows whole, cut by neither its card nor the window.
      const pill = grid.getByRole("textbox", { name: "Add to or take from Groceries" });
      await pill.focus();
      await pill.pressSequentially("20000");
      const note = grid.locator(".brow", { hasText: "Groceries" }).getByRole("alert");
      assert.equal((await note.innerText()).replace(/\s+/g, " ").trim(), "Only $12,513.35 is ready to assign. You can add up to that.");
      assert.deepEqual(await clippedBy(note), [], `${where}: the note is cut off`);
      await pill.press("Escape");
      await note.waitFor({ state: "detached" });
      assert.equal(await pill.inputValue(), "");
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

/**
 * Five figures in every stat: Checking at $153,456.78 from last month, all but $30,000.00 assigned to Nest egg then,
 * and this month $15,234.56 of income, $12,345.67 assigned to Renovation and $10,987.65 spent from it.
 * Ready to assign is $32,888.89; Nest egg and its group Savings have $123,456.78 available.
 */
async function bigMonth(url: string) {
  const budgetId = await seedBudget(url, "Renovation year");
  const month = monthKey();
  const checking = await post(url, `/api/budgets/${budgetId}/accounts`, { name: "Checking", type: "checking", startingBalance: 15_345_678, startingDate: `${monthKey(-1)}-01` });
  const renovation = await post(url, `/api/budgets/${budgetId}/buckets`, { name: "Renovation", newGroupName: "Home", type: "plain" });
  const nestEgg = await post(url, `/api/budgets/${budgetId}/buckets`, { name: "Nest egg", newGroupName: "Savings", type: "plain" });
  await post(url, `/api/buckets/${nestEgg.id}/assign`, { month: monthKey(-1), amount: 12_345_678 }, 200);
  const add = (amount: number, category: object) => post(url, `/api/accounts/${checking.id}/transactions`, { date: `${month}-01`, amount, category });
  await add(1_523_456, { kind: "income" });
  await post(url, `/api/buckets/${renovation.id}/assign`, { month, amount: 1_234_567 }, 200);
  await add(-1_098_765, { kind: "bucket", bucketId: renovation.id });
  return { budgetId };
}

test("at 320, 360 and 390px the phone's strip keeps five-figure stats and Ready to assign on one line", { timeout: 90_000 }, async (t) => {
  const app = await openApp(t, { width: 390, height: 844, touch: true });
  const { page } = app;
  const { budgetId } = await bigMonth(app.url);
  for (const width of [320, 360, 390]) {
    await t.test(`${width}px: Ready to assign spans the strip and every figure shows whole`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await openAt(page, `${app.url}/budgets/${budgetId}/buckets`, { width, height: 844 });
      const strip = summaryStrip(page);
      assert.equal((await strip.locator(".ready-figure").innerText()).replace(/\s+/g, ""), "$32,888.89");
      assert.deepEqual((await strip.locator(".stat .figure").allInnerTexts()).map((text) => text.trim()), ["$15,234.56", "$12,345.67", "$10,987.65"]);
      await assertSummaryStrip(page, true, where);
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

test("from 780 to 1280px the Buckets table's Spent and Available keep five- and six-figure amounts inside their cells", { timeout: 90_000 }, async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { budgetId } = await bigMonth(app.url);
  for (const width of [...topBarWidths, ...sidebarWidths]) {
    await t.test(`${width}px: every bucket's and group's Spent and Available fits its cell`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await openAt(page, `${app.url}/budgets/${budgetId}/buckets`, { width, height: 900 });
      const grid = page.getByRole("table", { name: "Buckets" });
      const spent = grid.locator(".brow .c.spent, .bgroup .c.spent");
      const available = grid.locator(".brow .c.avail, .bgroup .c.avail");
      // Renovation and its group Home spent $10,987.65; Nest egg and its group Savings hold $123,456.78.
      assert.equal((await spent.allInnerTexts()).filter((text) => text.includes("10,987.65")).length, 2);
      assert.equal((await available.allInnerTexts()).filter((text) => text.includes("123,456.78")).length, 2);
      await assertTextFits(spent, `${where} Spent`);
      await assertTextFits(available, `${where} Available`);
      assert.equal(await noHorizontalScroll(page), true, `${where} the page does not scroll sideways`);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

/**
 * Every label that shows in each Recent activity row (its payee, or its category in the payee's place, and the line
 * under it on phones; its payee, category and account on desktop): how far its text reaches, against the content box
 * of its column. A label that hides its overflow shows only up to its own edges, and says whether it ends in an
 * ellipsis; a label that wraps shows all of its text.
 */
const activityLabels = (rows: Locator) => rows.evaluateAll((nodes) => nodes.map((row) => [...row.querySelectorAll(".pn, .pfall, .sub, .cn")]
  .filter((label) => label.textContent && label.getClientRects().length)
  .map((label) => {
    const range = document.createRange();
    range.selectNodeContents(label);
    const text = range.getBoundingClientRect();
    const edges = label.getBoundingClientRect();
    const style = getComputedStyle(label);
    const hides = style.overflowX !== "visible";
    const column = label.closest(".c")!;
    const columnBox = column.getBoundingClientRect();
    const columnStyle = getComputedStyle(column);
    return {
      text: label.textContent ?? "",
      left: hides ? Math.max(text.left, edges.left) : text.left, right: hides ? Math.min(text.right, edges.right) : text.right,
      start: columnBox.left + parseFloat(columnStyle.paddingLeft), end: columnBox.right - parseFloat(columnStyle.paddingRight),
      ellipsis: hides && style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap" && label.scrollWidth > label.clientWidth + 1,
    };
  })));

test("Recent activity keeps payees, and a category in a payee's place, in their column before a whole amount on Buckets and Accounts", { timeout: 90_000 }, async (t) => {
  const app = await openApp(t, { width: 320, height: 844, touch: true });
  const { page } = app;
  const client = createClient(app.url);
  const { budget, checking, visa } = await seedRichBudget(client);
  const seededPayee = "Northwind Logistics Payroll Direct Deposit";
  const longerPayee = `${seededPayee} including warehouse inventory overtime and the annual performance bonus`;
  await client.addTransaction(checking.id, { payee: longerPayee, amount: 241_200, category: { kind: "income" } });
  // Corner Café's row loses its payee to a bucket with the longest one-word name a bucket can have, which shows in the
  // payee's place on phones and in the Category column on desktop.
  const longName = "Supercalifragilisticexpialidocious".repeat(2).slice(0, MAX_BUCKET_NAME_LENGTH);
  const bucket = await client.createBucket(budget.id, { name: longName, newGroupName: "Odds and ends", type: "plain" });
  const cafe = (await client.listTransactions(visa.id)).transactions.find((transaction) => transaction.payee === "Corner Café")!;
  await client.editTransaction(cafe.id, { payee: "", category: { kind: "bucket", bucketId: bucket.id } });

  for (const width of touchWidths) {
    for (const route of ["buckets", "accounts"]) {
      await t.test(`${route} at ${width}px: every payee and category stays in its column, before an amount that shows whole`, { timeout: 30_000 }, async () => {
        const where = `${route} at ${width}px`;
        await openAt(page, `${app.url}/budgets/${budget.id}/${route}`, { width, height: 844 });
        const rows = page.getByRole("table", { name: "Recent activity" }).locator(".arow");
        assert.deepEqual(await rows.filter({ hasText: seededPayee }).locator(".c.amt").allInnerTexts(), ["2,412.00", "2,412.00"], `${where}: both long payees show`);
        const amounts = rows.locator(".c.amt");
        await assertTextFits(amounts, `${where} the amount`);
        const amountStarts = (await textBoxes(amounts)).map((amount) => amount.left);
        const labelsByRow = await activityLabels(rows);
        for (const [index, labels] of labelsByRow.entries()) {
          for (const label of labels) {
            assert.ok(label.left >= label.start - 1 && label.right <= label.end + 1,
              `${where}: "${label.text}" runs ${label.left.toFixed(1)}–${label.right.toFixed(1)} in a column with room for ${label.start.toFixed(1)}–${label.end.toFixed(1)}`);
            assert.ok(label.right <= amountStarts[index]! - 1,
              `${where}: "${label.text}" ends at ${label.right.toFixed(1)}, with no gap before the amount at ${amountStarts[index]!.toFixed(1)}`);
          }
        }
        const labels = labelsByRow.flat();
        await assertFullText(rows.locator(".payee"), `${where}: complete payees and phone details`);
        if (width > 760) await assertFullText(rows.locator(".cat, .acct"), `${where}: complete categories and accounts`);
        const names = labels.filter((label) => label.text === longName);
        assert.equal(names.length, 1, `${where}: the long bucket name shows once`);
        if (width <= 760) assert.equal(names[0]!.ellipsis, false, `${where}: the long bucket name shows whole, not cut short with an ellipsis`);
        assert.equal(await noHorizontalScroll(page), true, `${where}: the page does not scroll sideways`);
      });
    }
  }
  assert.deepEqual(app.pageErrors, []);
});

/** The shared text checks, plus a recurring vessel's placement beside its monthly line. */
async function assertRecurringFits(row: Locator, wording: string, where: string): Promise<void> {
  const detail = row.locator(".det");
  assert.equal((await detail.innerText()).replace(/\s+/g, " ").trim(), wording, where);
  await assertFullText(detail, where);
  const layout = await detail.evaluate((cell) => {
    const rect = (box: DOMRect) => ({ x: box.x, y: box.y, width: box.width, height: box.height });
    const outer = cell.getBoundingClientRect();
    const style = getComputedStyle(cell);
    const room = {
      x: outer.x + parseFloat(style.paddingLeft), y: outer.y + parseFloat(style.paddingTop),
      width: outer.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: outer.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    };
    const bucket = cell.closest(".brow")!;
    return {
      room, vessel: rect(cell.querySelector(".vessel")!.getBoundingClientRect()),
      monthly: rect(cell.querySelector(".monthly-line")!.getBoundingClientRect()),
      row: rect(bucket.getBoundingClientRect()),
      neighbours: [".bname", ".avail"].map((selector) => rect(bucket.querySelector(selector)!.getBoundingClientRect())),
    };
  });
  assert.ok(inside(layout.vessel, layout.room), `${where}: vessel stays inside the content area`);
  assert.ok(inside(layout.monthly, layout.room) && inside(layout.monthly, layout.row), `${where}: the row contains the monthly line`);
  for (const other of [layout.vessel, ...layout.neighbours]) {
    assert.ok(apart(layout.monthly, other), `${where}: monthly text stays clear of the vessel, name and Available`);
  }
}

test("recurring monthly amounts and wording show whole as narrow rows grow", { timeout: 90_000 }, async (t) => {
  // Touch hides emulated scrollbars in all engines, so 761px really exercises the desktop breakpoint.
  const app = await openApp(t, { width: 320, height: 844, touch: true });
  const { page } = app;
  const client = createClient(app.url);
  const { budget, checking, month } = await seedRichBudget(client);
  await client.addTransaction(checking.id, { amount: 5_000_000, category: { kind: "income" } });
  const group = await client.createGroup(budget.id, { name: "Large amounts" });
  const states = [
    { name: "Large recurring", assigned: 190_000, wording: "$1,900.00 of $20,000.00 per month", emphasis: "$1,900.00" },
    { name: "Zero assigned", assigned: 0, wording: "$0.00 of $20,000.00 per month", emphasis: "$0.00" },
    { name: "Exactly met", assigned: 2_000_000, wording: "$20,000.00 per month", emphasis: null },
    { name: "Overassigned", assigned: 2_010_000, wording: "$20,100.00 of $20,000.00 per month", emphasis: "$20,100.00" },
  ];
  for (const state of states) {
    const bucket = await client.createBucket(budget.id, { name: state.name, groupId: group.id, type: "recurring", amount: 2_000_000 });
    if (state.assigned) await client.assign(bucket.id, { month, amount: state.assigned });
  }

  for (const width of touchWidths) {
    await t.test(`${width}px: recurring amounts and every word remain readable in each assigned state`, async () => {
      await openAt(page, `${app.url}/budgets/${budget.id}/buckets`, { width, height: 844 });
      assert.equal(await page.evaluate(() => matchMedia("(min-width: 761px)").matches), width >= 761);
      for (const state of [
        ...states,
        { name: "Rent", wording: "$1,650.00 per month", emphasis: null },
        { name: "Groceries", wording: "$300.00 of $600.00 per month", emphasis: "$300.00" },
      ]) {
        const where = `${state.name} at ${width}px`;
        const row = page.locator(".brow", { has: page.getByText(state.name, { exact: true }) });
        await assertRecurringFits(row, state.wording, where);
        await assertFigureFits(row.locator(".name"), ".bname", `${where}: name`);
        await assertFigureFits(row.locator(".fig"), ".avail", `${where}: Available`);
        const assigned = row.locator(".det .fund");
        assert.deepEqual(await assigned.allTextContents(), state.emphasis ? [state.emphasis] : [], `${where}: Assigned emphasis`);
        if (state.emphasis) {
          assert.ok(await assigned.evaluate((node) => Number(getComputedStyle(node).fontWeight) > Number(getComputedStyle(node.parentElement!).fontWeight)),
            `${where}: Assigned is emphasised`);
        }
      }
      assert.equal(await noHorizontalScroll(page), true);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

test("goals show their complete amounts, dates and monthly shares without overlapping their percentages", { timeout: 90_000 }, async (t) => {
  const app = await openApp(t, { width: 320, height: 844, touch: true });
  const { page } = app;
  const { budget } = await seedRichBudget(createClient(app.url));
  const percentages = page.locator(".brow.is-goal .goal .pct");
  for (const width of touchWidths) {
    await t.test(`${width}px: goal details wrap and stay clear of the bar and percentage`, { timeout: 30_000 }, async () => {
      const where = `At ${width}px`;
      await openAt(page, `${app.url}/budgets/${budget.id}/buckets`, { width, height: 844 });
      const percentageTexts = await textBoxes(percentages);
      const rows = page.locator(".brow.is-goal");
      assert.deepEqual(await rows.locator(".name").allTextContents(), ["Vacation", "Laptop", "Bike", "House deposit"]);
      assert.equal(percentageTexts[2]!.text, "100%", `${where}: Bike is fully saved`);
      await assertTextFits(percentages, `${where} a goal's percentage`);
      await assertFullText(rows.locator(".det"), `${where}: all goal details`);
      await assertFullText(rows.locator(".gmeta"), `${where}: goal amounts`);
      for (const row of await rows.all()) {
        const bar = await box(row.locator(".bar"));
        const percent = await box(row.locator(".pct"));
        const amount = await box(row.locator(".gmeta"));
        assert.ok(apart(bar, percent) && apart(bar, amount) && apart(percent, amount), `${where}: bar, percentage and amount stay separate`);
      }
      assert.equal(await noHorizontalScroll(page), true, `${where}: the page does not scroll sideways`);
    });
  }
  assert.deepEqual(app.pageErrors, []);
});

test("the sideways-scroll check fails on a page wider than a touch phone's window", { timeout: 30_000 }, async (t) => {
  const app = await openApp(t, { width: 320, height: 844, touch: true });
  const { page } = app;
  await page.goto(app.url);
  await ready(page);
  assert.equal(await noHorizontalScroll(page), true);
  // 300px too wide: with touch, Chromium widens window.innerWidth to fit it.
  await page.evaluate(() => {
    const wide = document.createElement("div");
    wide.style.width = "620px";
    wide.style.height = "1px";
    document.body.append(wide);
  });
  assert.equal(await noHorizontalScroll(page), false);
  assert.deepEqual(app.pageErrors, []);
});

test("Reconcile keeps card controls and the full difference readable across breakpoints", async (t) => {
  const { page, url } = await openApp(t, { touch: true });
  const { budgetId, card } = await household(url);
  await openAt(page, `${url}/budgets/${budgetId}/accounts/${card.id}`, { width: 390, height: 844 });
  await page.getByRole("button", { name: "Reconcile" }).click();
  await page.getByLabel("Bank balance", { exact: true }).fill("999999999.99");
  for (const width of touchWidths) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await noHorizontalScroll(page), true, `at ${width}px`);
    await assertFullText(page.locator(".difference"), `difference at ${width}px`);
    await assertFullText(page.getByRole("radiogroup", { name: "Card balance" }), `card controls at ${width}px`);
  }
});

test("account figures stay separate and readable with long balances across breakpoints", async (t) => {
  const { page, url } = await openApp(t, { touch: true });
  const { budgetId, checking } = await household(url);
  await post(url, `/api/accounts/${checking.id}/transactions`, { amount: 99_999_999_999, cleared: true, category: { kind: "income" } });
  for (const width of [320, 760, 761, 780, 1139, 1140]) {
    await openAt(page, `${url}/budgets/${budgetId}/accounts`, { width, height: 844 });
    const row = page.locator(".orow", { hasText: "Everyday Checking" });
    const figures = row.locator("td.num");
    if (width >= 761) {
      const lines = await row.locator(".aname a").evaluate(link => link.getClientRects().length);
      assert.ok(lines <= 2, `account name takes ${lines} lines at ${width}px`);
    }
    assert.equal(await figures.count(), 4);
    for (const [index, figure] of (await figures.all()).entries()) await assertFullText(figure, `account figure ${index} at ${width}px`);
    assert.ok(apart(await box(figures.nth(0)), await box(figures.nth(1))), `cleared and uncleared at ${width}px`);
    await openAt(page, `${url}/budgets/${budgetId}/accounts/${checking.id}`, { width, height: 844 });
    await assertFullText(page.locator(".reg .rrow .amt, .reg .rrow .bal"), `register figures at ${width}px`);
    assert.equal(await noHorizontalScroll(page), true);
  }
});

test("landscape touch keeps register fields and assignment pills readable at 16px", async t => {
  const { page, url } = await openApp(t, { touch: true });
  const { budgetId, checking } = await household(url);
  for (const width of [761, 844]) {
    const size = { width, height: 390 };
    await openAt(page, `${url}/budgets/${budgetId}/accounts/${checking.id}`, size);
    assert.ok(await page.evaluate(() => matchMedia("(pointer: coarse)").matches));
    const entry = page.locator("form.entry");
    for (const field of await entry.locator(".cin").all()) {
      assert.equal(await field.evaluate(node => getComputedStyle(node).fontSize), "16px");
    }
    for (const [name, value] of [["Payee", "Bakery"], ["Memo", "Bread"], ["Amount", "1234.56"]] as const) {
      const field = entry.getByLabel(name);
      await field.fill(value);
      await assertShowsValue(field, `${name} at ${width}px`);
    }
    assert.ok(await noHorizontalScroll(page));
    await openAt(page, `${url}/budgets/${budgetId}/buckets`, size);
    const pill = page.locator(".brow", { hasText: "Groceries" }).locator(".pill-in");
    assert.equal(await pill.evaluate(node => getComputedStyle(node).fontSize), "16px");
    await pill.fill("1234.56");
    await assertShowsValue(pill, `assignment at ${width}px`);
    assert.ok(await noHorizontalScroll(page));
  }
});
