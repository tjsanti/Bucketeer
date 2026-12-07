import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SAMPLE_TODAY, seedSampleBudget } from "./sample-budget.ts";
import type { SampleBudget } from "./sample-budget.ts";

// Shared by `npm run demo` and the screenshot script. Node runs these scripts from their .ts files with types
// stripped, so the app itself comes from dist, which the caller has built.

export interface DemoOptions {
  /** "sample" seeds the fixed sample budget (scripts/sample-budget.ts); "empty" starts with no budget. */
  data: "sample" | "empty";
  /** Shown in the page title and a banner, so the copy can't pass for the real budget. */
  label?: string;
  host?: string;
  /** 0, the default, picks a free port. */
  port?: number;
}

export interface Demo {
  /** Where the server listens, with no trailing slash. */
  url: string;
  /** The seeded budget, when `data` is "sample". */
  sample: SampleBudget | undefined;
  close(): Promise<void>;
}

/**
 * A clock that starts at noon UTC on SAMPLE_TODAY and then runs in real time, never returning the same instant
 * twice, so rows written together keep the order they were written in.
 */
function sampleClock(): () => Date {
  const offset = Date.parse(`${SAMPLE_TODAY}T12:00:00Z`) - Date.now();
  let last = 0;
  return () => {
    last = Math.max(last + 1, Date.now() + offset);
    return new Date(last);
  };
}

const dist = (path: string) => import(pathToFileURL(resolve("dist", path)).href);

/** Starts the built app on a throwaway in-memory database whose today is SAMPLE_TODAY in UTC. */
export async function startDemo(options: DemoOptions): Promise<Demo> {
  const { openBucketeer } = await dist("core/index.js") as typeof import("../src/core/index.js");
  const { createApi } = await dist("api.js") as typeof import("../src/api.js");
  const { trackGracefulClose } = await dist("shutdown.js") as typeof import("../src/shutdown.js");
  const { createClient } = await dist("client.js") as typeof import("../src/client.js");

  const core = openBucketeer(":memory:", { now: sampleClock(), timeZone: "UTC" });
  const server = createApi(core, options.label ? { label: options.label } : {});
  const closeGracefully = trackGracefulClose(server);
  server.listen(options.port ?? 0, options.host ?? "127.0.0.1");
  await Promise.race([once(server, "listening"), once(server, "error").then(([error]) => { core.close(); throw error; })]);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The demo server has no port.");
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
  const url = `http://${host}:${address.port}`;

  const close = () => new Promise<void>((done) => closeGracefully(1_000, () => { core.close(); done(); }));
  try {
    const sample = options.data === "sample" ? await seedSampleBudget(createClient(url)) : undefined;
    return { url, sample, close };
  } catch (error) {
    await close();
    throw error;
  }
}
