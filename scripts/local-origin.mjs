import { chmod, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import next from "next";

const socketPath = process.env.OMNIDESK_ORIGIN_SOCKET;
if (!socketPath?.startsWith("/")) throw new Error("OMNIDESK_ORIGIN_SOCKET must be an absolute path");
const socketMode = process.env.OMNIDESK_ORIGIN_SOCKET_MODE ?? "0600";
if (socketMode !== "0600" && socketMode !== "0660") {
  throw new Error("OMNIDESK_ORIGIN_SOCKET_MODE must be 0600 or 0660");
}
const mode = socketMode === "0660" ? 0o660 : 0o600;

const app = next({ dev: false });
await app.prepare();
const server = createServer(app.getRequestHandler());
const previousUmask = process.umask(socketMode === "0660" ? 0o117 : 0o177);
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
} finally {
  process.umask(previousUmask);
}
await chmod(socketPath, mode);
console.log("Local Next origin listening on a private Unix socket");

async function stop() {
  await new Promise((resolve) => server.close(resolve));
  await unlink(socketPath).catch(() => undefined);
  process.exit(0);
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
