import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { startDemo } from "../scripts/demo-server.js";
import { createClient } from "../src/client.js";

test("npm run demo serves the fixed sample budget under its banner until it is stopped", { timeout: 60_000 }, async (t) => {
  const demo = spawn(process.execPath, ["scripts/demo.ts", "--no-build", "--label", "Test <copy> & \"more\""], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(demo, "exit");
  t.after(() => { if (demo.exitCode === null) demo.kill("SIGKILL"); });
  let stderr = "";
  demo.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const lines = createInterface({ input: demo.stdout });
  const [line] = await Promise.race([once(lines, "line"), exited.then(() => assert.fail(`The demo exited: ${stderr}`))]);
  const start = /(http:\/\/127\.0\.0\.1:\d+)(\/budgets\/[^/]+\/buckets)$/.exec(String(line));
  assert.ok(start?.[1] && start[2], String(line));
  const [, url, path] = start;

  const page = await (await fetch(`${url}${path}`)).text();
  assert.match(page, /<p class="instance" role="note">Test &#60;copy&#62; &#38; &#34;more&#34;<\/p>/);
  const client = createClient(url);
  const [budget] = await client.listBudgets();
  assert.equal(budget?.name, "Household");
  assert.equal((await client.monthRange(budget.id)).today, "2026-10-15");
  const october = await client.bucketMonth(budget.id, "2026-10");
  assert.ok(october.buckets.some((bucket) => bucket.name === "Eating out" && bucket.available < 0), "Eating out is overspent.");

  demo.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("the app's page has no banner unless the server is given a label", async (t) => {
  const demo = await startDemo({ data: "empty" });
  t.after(() => demo.close());
  const page = await (await fetch(`${demo.url}/`)).text();
  assert.match(page, /<main id="main"/);
  assert.doesNotMatch(page, /class="instance"/);
});
