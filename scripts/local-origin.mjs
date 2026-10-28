import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import next from "next";

const socketPath = process.env.OMNIDESK_ORIGIN_SOCKET;
if (!socketPath?.startsWith("/")) throw new Error("OMNIDESK_ORIGIN_SOCKET must be an absolute path");
const socketMode = process.env.OMNIDESK_ORIGIN_SOCKET_MODE ?? "0600";
if (socketMode !== "0600" && socketMode !== "0660") {
  throw new Error("OMNIDESK_ORIGIN_SOCKET_MODE must be 0600 or 0660");
}
const mode = socketMode === "0660" ? 0o660 : 0o600;

async function recoverStaleSocket() {
  let current;
  try {
    current = await lstat(socketPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!current.isSocket() || current.uid !== process.getuid() || (current.mode & 0o777) !== mode) {
    throw new Error("Origin socket path is occupied by an unexpected file");
  }
  const active = await new Promise((resolve, reject) => {
    const connection = createConnection(socketPath);
    connection.once("connect", () => { connection.destroy(); resolve(true); });
    connection.once("error", (error) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
  });
  if (active) throw new Error("Origin socket is already active");
  const latest = await lstat(socketPath).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!latest) return;
  if (!latest.isSocket() || latest.uid !== current.uid || (latest.mode & 0o777) !== mode ||
      latest.dev !== current.dev || latest.ino !== current.ino) {
    throw new Error("Origin socket changed during stale socket recovery");
  }
  await unlink(socketPath);
}

const app = next({ dev: false });
await app.prepare();
try {
  await recoverStaleSocket();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Origin socket recovery failed");
  process.exit(1);
}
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
