import type { createClient } from "../src/client.js";
import type { Account, Bucket, Budget, CategoryInput, NewBucketInput } from "../src/core/index.js";

/** The test copy's "today": every run of the sample budget sees the same dates, so screenshots stay comparable. */
export const SAMPLE_TODAY = "2026-10-15";

/** What `seedSampleBudget` made, by the names scripts refer to. */
export interface SampleBudget {
  budget: Budget;
  checking: Account;
  savings: Account;
  visa: Account;
  /** "YYYY-MM": the month of SAMPLE_TODAY. */
  month: string;
}

const months = ["2026-07", "2026-08", "2026-09", "2026-10"] as const;

/**
 * Seeds, through the app's HTTP `client` on a server whose today is SAMPLE_TODAY, a household budget with
 * July to mid-October of history. Its fixed dates and amounts give the same budget on every run.
 *
 * In October it shows: recurring buckets met (Rent) and partly assigned (Groceries); an overspent bucket (Eating
 * out); goals partly assigned (Vacation), fully assigned this month (Laptop), already reached (Bike) and with long
 * figures (House deposit); plain buckets (Fun money, Emergency fund); an archived bucket (Gym); and transactions with income,
 * spending, splits, transfers between three accounts, and one with a long payee and memo.
 */
export async function seedSampleBudget(client: ReturnType<typeof createClient>): Promise<SampleBudget> {
  const budget = await client.createBudget({ name: "Household" });
  const { current: month, today } = await client.monthRange(budget.id);
  if (today !== SAMPLE_TODAY) throw new Error(`Seeding: the server's today is ${today}, not ${SAMPLE_TODAY}.`);

  const account = (name: string, type: Account["type"], startingBalance: number) =>
    client.createAccount(budget.id, { name, type, startingBalance, startingDate: "2026-07-01" });
  const checking = await account("Checking", "checking", 120_000);
  const savings = await account("Savings", "savings", 650_000);
  const visa = await account("Visa", "credit-card", -41_209);

  const bucket = (input: NewBucketInput) => client.createBucket(budget.id, input);
  const groupOf = (made: Bucket) => made.groupId ?? (() => { throw new Error(`Seeding: ${made.name} has no group.`); })();
  const rent = await bucket({ name: "Rent", newGroupName: "Bills", colour: "blue", type: "recurring", amount: 165_000 });
  const bills = groupOf(rent);
  const power = await bucket({ name: "Electricity", groupId: bills, colour: "sun", type: "recurring", amount: 9_500 });
  const phone = await bucket({ name: "Phone & internet", groupId: bills, colour: "sky", type: "recurring", amount: 12_000 });
  const gym = await bucket({ name: "Gym", groupId: bills, colour: "slate", type: "recurring", amount: 4_500 });
  const groceries = await bucket({ name: "Groceries", newGroupName: "Everyday", colour: "green", type: "recurring", amount: 60_000 });
  const everyday = groupOf(groceries);
  const fuel = await bucket({ name: "Fuel", groupId: everyday, colour: "tangerine", type: "recurring", amount: 16_000 });
  const eatingOut = await bucket({ name: "Eating out", groupId: everyday, colour: "peach", type: "recurring", amount: 8_000 });
  const fun = await bucket({ name: "Fun money", groupId: everyday, colour: "rose", type: "plain" });
  const emergency = await bucket({ name: "Emergency fund", newGroupName: "Savings", colour: "denim", type: "plain" });
  const vacation = await bucket({ name: "Vacation", newGroupName: "Goals", colour: "teal", type: "goal", amount: 300_000, goalMonth: "2027-06" });
  const goals = groupOf(vacation);
  const laptop = await bucket({ name: "Laptop", groupId: goals, colour: "plum", type: "goal", amount: 180_000, goalMonth: "2027-01" });
  const bike = await bucket({ name: "Bike", groupId: goals, colour: "olive", type: "goal", amount: 60_000, goalMonth: "2026-10" });
  const house = await bucket({ name: "House deposit", groupId: goals, colour: "cocoa", type: "goal", amount: 250_000_000, goalMonth: "2027-10" });

  const add = (on: Account, date: string, amount: number, category: CategoryInput, payee = "", memo = "") =>
    client.addTransaction(on.id, { date, amount, category, payee, memo });
  const spend = (on: Account, date: string, amount: number, onto: Bucket, payee: string, memo = "") =>
    add(on, date, -amount, { kind: "bucket", bucketId: onto.id }, payee, memo);
  const assign = (onto: Bucket, at: string, amount: number) => client.assign(onto.id, { month: at, amount });

  for (const [index, at] of months.entries()) {
    const october = at === month;
    const on = (day: number) => `${at}-${String(day).padStart(2, "0")}`;
    // Income first, so every month's assigning has money to come from.
    if (october) {
      await add(checking, on(1), 241_200, { kind: "income" }, "Northwind Logistics Payroll Direct Deposit", "Paycheque, second half of the month, with the overtime from the warehouse inventory weekend");
    } else {
      await add(checking, on(1), 241_200, { kind: "income" }, "Northwind Logistics");
    }
    await add(checking, on(15), 241_200, { kind: "income" }, "Northwind Logistics");

    await assign(rent, at, 165_000);
    await assign(power, at, 9_500);
    await assign(phone, at, 12_000);
    await assign(fuel, at, 16_000);
    await assign(eatingOut, at, 8_000);
    await assign(fun, at, 10_000);
    await assign(house, at, october ? 34_567 : 30_000);
    await assign(groceries, at, october ? 30_000 : 60_000);
    await assign(vacation, at, october ? 10_000 : 25_000);
    if (!october) await assign(bike, at, 20_000);
    if (index < 2) await assign(gym, at, 4_500);
    if (october) {
      const view = await client.bucketMonth(budget.id, at);
      const share = view.buckets.find((row) => row.id === laptop.id)?.monthlyShare;
      if (!share) throw new Error("Seeding: Laptop has no monthly share.");
      await assign(laptop, at, share);
    } else {
      await assign(laptop, at, 30_000);
    }
    await assign(emergency, at, index === 0 ? 720_000 : 70_000);

    await spend(checking, on(1), 165_000, rent, "Maple Street Properties");
    await spend(checking, on(8), [9_140, 9_675, 8_820, 9_230][index]!, power, "City Power");
    await spend(checking, on(12), 12_000, phone, "Lakeline Mobile");
    if (index < 2) await spend(checking, on(5), 4_500, gym, "Riverside Gym");
    if (index > 0) await add(checking, on(2), -[87_340, 91_215, 84_690][index - 1]!, { kind: "transfer", accountId: visa.id }, "", "Card payment");

    await spend(visa, on(3), [14_820, 13_975, 15_240, 14_410][index]!, groceries, "Superstore");
    await add(visa, on(10), -8_000, { kind: "split", lines: [
      { bucketId: groceries.id, amount: -7_000, memo: "Weekly shop" },
      { bucketId: fun.id, amount: -1_000, memo: "Magazine" },
    ] }, "Superstore");
    await spend(visa, on(6), [5_820, 6_140, 5_590, 6_310][index]!, fuel, "Highway Fuel");
    if (october) {
      // Three meals out leave Eating out overspent this month.
      await spend(visa, on(4), 3_890, eatingOut, "Corner Café", "Lunch");
      await spend(visa, on(9), 4_510, eatingOut, "Noodle Bar");
      await spend(visa, on(13), 2_840, eatingOut, "Corner Café", "Lunch");
      continue;
    }
    // Meals out use up each month's Eating out, so none carries into October.
    await spend(visa, on(14), [2_350, 4_120, 3_060][index]!, eatingOut, "Corner Café", "Lunch");
    await spend(visa, on(21), [5_650, 3_880, 4_940][index]!, eatingOut, "Noodle Bar");
    await spend(visa, on(17), [13_640, 15_020, 14_180][index]!, groceries, "Green Grocer");
    await spend(visa, on(18), 3_200, fun, "Starlight Cinema");
    await spend(visa, on(20), [6_020, 5_880, 6_450][index]!, fuel, "Highway Fuel");
    await spend(visa, on(24), [15_310, 14_870, 15_620][index]!, groceries, "Superstore");
    await add(checking, on(16), -120_000, { kind: "transfer", accountId: savings.id }, "", "Monthly saving");
  }
  await client.archiveBucket(gym.id);

  return { budget, checking, savings, visa, month };
}
