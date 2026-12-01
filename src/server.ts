import type { ServerResponse } from "node:http";
import { Server as NetServer } from "node:net";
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
// Responses from their request until they have flushed or their connection has closed.
const responses = new Set<ServerResponse>();
server.on("request", (_request, response) => {
  responses.add(response);
  response.once("close", () => {
    responses.delete(response);
    if (shuttingDown) closeIdleConnections();
  });
});

// Node's sweep also destroys a connection whose response has ended but is still flushing, so it waits until none is.
// Shutdown can't finish before that connection closes anyway, and its close sweeps again.
function closeIdleConnections(): void {
  if (![...responses].some((response) => response.writableEnded)) server.closeIdleConnections();
}

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
  deadline.unref();
  // http.Server's close() sweeps idle connections without that wait, so close only the listener.
  NetServer.prototype.close.call(server, () => {
    clearTimeout(deadline);
    core.close();
  });
  closeIdleConnections();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
