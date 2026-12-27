import { scheduleCheckMs } from "./core/backup-settings.js";
import { createApi } from "./api.js";
import { CoreHolder } from "./core-holder.js";
import { startup } from "./startup.js";
import { trackGracefulClose } from "./shutdown.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer between 0 and 65535.");
const cores = new CoreHolder(startup(process.env.DATABASE_PATH ?? "data/bucketeer.sqlite", process.env.BUCKETEER_BACKUP_DIR ?? ""));
const server = createApi(cores);
// Node drops a connection after 5 idle seconds; keeping it a minute saves a
// network round trip on the next tap.
server.keepAliveTimeout = 60_000;
// Follow the active core across restores. Re-read the interval in memory so a
// shorter schedule takes effect promptly, but normally check disk every 3 minutes.
let checkedAt = 0;
function checkSchedule() {
  const core = cores.current;
  if (core.status !== "ok") return;
  const interval = core.backupSettings().intervalHours;
  const now = Date.now();
  if (interval === null || now - checkedAt < scheduleCheckMs(interval)) return;
  checkedAt = now;
  core.checkBackups();
}
checkSchedule();
const schedule = setInterval(checkSchedule, 1000).unref();
server.once("close", () => clearInterval(schedule));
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
