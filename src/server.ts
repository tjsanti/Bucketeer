import { createApi } from "./api.js";
import { openBucketeer } from "./core/index.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer between 0 and 65535.");
const core = openBucketeer(process.env.DATABASE_PATH ?? "data/bucketeer.sqlite");
const server = createApi(core);

server.on("error", (error) => {
  core.close();
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
  const address = server.address();
  console.log(`Bucketeer listening on port ${typeof address === "object" && address ? address.port : port}`);
});

let shuttingDown = false;
server.on("request", (_request, response) => {
  response.once("finish", () => {
    if (shuttingDown) server.closeIdleConnections();
  });
});

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
  deadline.unref();
  server.close(() => {
    clearTimeout(deadline);
    core.close();
  });
  server.closeIdleConnections();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
