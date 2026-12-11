import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, openApp } from "./harness.js";

test("pageErrors identifies a logged Error and ignores resource failures", async (t) => {
  const { page, pageErrors } = await openApp(t);
  await page.evaluate(() => {
    console.error("Failed to load resource: unavailable");
    console.error(new Error("Could not draw the register"));
  });
  await eventually(() => {
    assert.equal(pageErrors.length, 1);
    assert.match(pageErrors[0]!, /^console\.error: .*Could not draw the register/);
  });
});
