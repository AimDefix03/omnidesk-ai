import { chmod, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import next from "next";

const socketPath = process.env.OMNIDESK_ORIGIN_SOCKET;
if (!socketPath?.startsWith("/")) throw new Error("OMNIDESK_ORIGIN_SOCKET must be an absolute path");

const app = next({ dev: false });
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(socketPath, resolve);
});
await chmod(socketPath, 0o600);
console.log("Local Next origin listening on a private Unix socket");

async function stop() {
  await new Promise((resolve) => server.close(resolve));
  await unlink(socketPath).catch(() => undefined);
  process.exit(0);
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
