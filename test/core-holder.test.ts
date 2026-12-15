import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApi } from "../src/api.js";
import { createClient } from "../src/client.js";
import { CoreHolder } from "../src/core-holder.js";
import { openBucketeer } from "../src/core/index.js";
import { trackGracefulClose } from "../src/shutdown.js";

test("the same HTTP server answers from a replacement core", async (t) => {
  const original = openBucketeer(":memory:");
  const cores = new CoreHolder(original);
  const server = createApi(cores);
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = createClient(`http://127.0.0.1:${address.port}`);
  const before = await client.createBudget({ name: "Before" });
  assert.deepEqual(await client.listBudgets(), [before]);

  const replacement = openBucketeer(":memory:");
  const after = replacement.createBudget({ name: "After" });
  cores.replace(replacement);
  assert.deepEqual(await client.listBudgets(), [after]);
});

test("graceful shutdown closes the replacement after the original has been retired", async () => {
  const original = openBucketeer(":memory:");
  const cores = new CoreHolder(original);
  const server = createApi(cores);
  const closeGracefully = trackGracefulClose(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const replacement = openBucketeer(":memory:");
  cores.replace(replacement);
  assert.throws(() => original.listBudgets());
  await new Promise<void>((done) => closeGracefully(1_000, done));
  assert.throws(() => replacement.listBudgets());
});

test("a holder can report why no core is ready and resume with another core", () => {
  const cores = new CoreHolder(openBucketeer(":memory:"));
  cores.replace({ reason: "Database unavailable" });
  assert.deepEqual(cores.current, { reason: "Database unavailable" });
  const replacement = openBucketeer(":memory:");
  cores.replace(replacement);
  assert.equal(cores.current, replacement);
  cores.close();
});
