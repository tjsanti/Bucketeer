import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { startDemo } from "./demo-server.ts";
import { SAMPLE_TODAY } from "./sample-budget.ts";
import { distIsStale } from "./stale-dist.ts";

const usage = `Runs a test copy of the built app beside the real one: its own port, a throwaway in-memory database, and a
banner on every page. Its today is always ${SAMPLE_TODAY}. Ctrl-C stops it and discards its data.

  npm run demo -- [options]

  --data      sample | empty                                       (sample: the fixed budget in scripts/sample-budget.ts)
  --port      port to listen on; 0 picks a free one                (0)
  --host      address to listen on; a Tailscale IP reaches it from a phone   (127.0.0.1)
  --label     the banner's text                                    ("Test copy · " and the git branch)
  --no-build  fail instead of building when dist is incomplete or older than src

Prints the URL to open once it is ready.`;

function fail(message: string): never {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}
const options = {
  "no-build": { type: "boolean" },
  data: { type: "string", default: "sample" },
  port: { type: "string", default: "0" },
  host: { type: "string", default: "127.0.0.1" },
  label: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;
const values = (() => {
  try {
    return parseArgs({ options }).values;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
})();
if (values.help) {
  console.log(usage);
  process.exit(0);
}
const data = values.data === "sample" || values.data === "empty" ? values.data : fail(`--data must be sample or empty, not "${values.data}".`);
const port = Number(values.port);
if (!(Number.isInteger(port) && port >= 0 && port <= 65535)) fail(`--port must be a whole number from 0 to 65535, not "${values.port}".`);
const branch = (() => {
  try {
    return execFileSync("git", ["branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
})();
const label = values.label ?? (branch ? `Test copy · ${branch}` : "Test copy");

if (distIsStale(process.cwd())) {
  if (values["no-build"]) {
    console.error("dist is incomplete or older than src. Run npm run build.");
    process.exit(1);
  }
  console.error("dist is stale; running npm run build...");
  const build = spawnSync("npm", ["run", "build"], { stdio: ["ignore", process.stderr, "inherit"] });
  if (build.status !== 0) {
    console.error("The build failed. Fix it and run npm run build.");
    process.exit(1);
  }
}

const demo = await startDemo({ data, label, host: values.host, port });
const start = demo.sample ? `${demo.url}/budgets/${demo.sample.budget.id}/buckets` : demo.url;
console.log(`${label}: ${start}`);
console.log(`${data === "sample" ? "Sample budget" : "No budgets"}, today ${SAMPLE_TODAY}. Ctrl-C stops it and discards its data.`);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => void demo.close());
}
