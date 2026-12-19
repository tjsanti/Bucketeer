import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { openBucketeer, type BucketeerOptions } from "../src/core/index.js";

export const novemberClock = { now: () => new Date("2026-11-20T12:00:00.000Z"), timeZone: "UTC" };

interface CliOptions {
  clock?: Pick<BucketeerOptions, "now" | "timeZone">;
}

export async function startCli(t: TestContext, { clock }: CliOptions = {}) {
  const core = openBucketeer(":memory:", clock);
  const server = createApi(core);
  t.after(async () => {
    try {
      if (server.listening) await server[Symbol.asyncDispose]();
    } finally {
      core.close();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;

  function run(overrides: NodeJS.ProcessEnv, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const env = { ...process.env, BUCKETEER_URL: url, BUCKETEER_BUDGET: "", ...overrides };
    return new Promise((resolveResult) => {
      execFile(process.execPath, [resolve("dist/cli.js"), ...args], { env }, (error, stdout, stderr) => {
        resolveResult({ code: error ? Number(error.code) || 1 : 0, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });
  }
  const cli = (...args: string[]) => run({}, ...args);
  return { core, cli, run };
}
