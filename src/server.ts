import { createApi } from "./api.js";
import { CoreHolder } from "./core-holder.js";
import { openBucketeer } from "./core/index.js";
import { trackGracefulClose } from "./shutdown.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer between 0 and 65535.");
const cores = new CoreHolder(openBucketeer(process.env.DATABASE_PATH ?? "data/bucketeer.sqlite", {
  backupDir: process.env.BUCKETEER_BACKUP_DIR ?? "",
}));
const server = createApi(cores);
const closeGracefully = trackGracefulClose(server);

server.on("error", (error) => {
  cores.close();
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
  const address = server.address();
  console.log(`Bucketeer listening on port ${typeof address === "object" && address ? address.port : port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => closeGracefully(5_000));
}
