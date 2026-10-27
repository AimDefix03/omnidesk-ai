import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !runtimeDatabaseUrl) throw new Error("Database URLs are required");
const cwd = fileURLToPath(new URL("..", import.meta.url));
const databaseName = `omnidesk_proxy_test_${randomBytes(6).toString("hex")}`;
const adminTestUrl = new URL(databaseUrl);
adminTestUrl.pathname = `/${databaseName}`;
const runtimeTestUrl = new URL(runtimeDatabaseUrl);
runtimeTestUrl.pathname = `/${databaseName}`;
const admin = new pg.Client({ connectionString: databaseUrl });
const testDb = new pg.Client({ connectionString: adminTestUrl.toString() });
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const proxyScript = fileURLToPath(new URL("local-proxy.mjs", import.meta.url));
const originScript = fileURLToPath(new URL("local-origin.mjs", import.meta.url));
const tempDir = await mkdtemp(join(tmpdir(), "omnidesk-proxy-"));
const socketPath = join(tempDir, "next.sock");
const authSecret = randomBytes(32).toString("hex");
const bookingSecret = randomBytes(32).toString("hex");
const authHashKey = randomBytes(32).toString("hex");
const bookingHashKey = randomBytes(32).toString("hex");
let adminConnected = false;
let originProcess;
let proxyProcess;
let proxyLog = "";
let originLog = "";

function assert(value, message) { if (!value) throw new Error(message); }
async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert(address && typeof address !== "string", "No local port available");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}
async function stop(child) {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(5000)]);
  }
}
function directSocket(path, method = "GET", body) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path, method, headers: { origin: proxyOrigin, ...(body ? { "content-type": "application/json" } : {}) } }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("error", reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}
let proxyOrigin;

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await testDb.connect();
  const migrated = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd, env: { ...process.env, DATABASE_URL: adminTestUrl.toString() }, stdio: "ignore",
  });
  assert(!migrated.error && migrated.status === 0, "Proxy test migrations failed");

  const port = await freePort();
  proxyOrigin = `http://127.0.0.1:${port}`;
  const sharedEnv = {
    ...process.env, DATABASE_URL: runtimeTestUrl.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: proxyOrigin, AUTH_VERIFICATION_MODE: "off", PUBLIC_BOOKING_ENABLED: "true", AUTH_RATE_LIMIT_ENABLED: "true",
    AUTH_PROXY_SECRET: authSecret, AUTH_IP_HASH_KEY: authHashKey,
    PUBLIC_BOOKING_PROXY_SECRET: bookingSecret, PUBLIC_BOOKING_IP_HASH_KEY: bookingHashKey,
    OMNIDESK_ORIGIN_SOCKET: socketPath,
  };
  originProcess = spawn(process.execPath, [originScript], { cwd, env: sharedEnv, stdio: ["ignore", "pipe", "pipe"] });
  originProcess.stdout.on("data", (chunk) => { originLog += chunk.toString(); });
  originProcess.stderr.on("data", (chunk) => { originLog += chunk.toString(); });
  for (let attempt = 0; attempt < 80 && !existsSync(socketPath); attempt += 1) {
    if (originProcess.exitCode !== null) throw new Error(`Local origin exited: ${originLog.slice(-500)}`);
    await delay(250);
  }
  assert(existsSync(socketPath), `Local origin did not create socket: ${originLog.slice(-500)}`);
  let socket = await stat(socketPath);
  for (let attempt = 0; attempt < 20 && (socket.mode & 0o777) !== 0o600; attempt += 1) {
    await delay(50);
    socket = await stat(socketPath);
  }
  const directory = await stat(tempDir);
  assert(socket.isSocket() && (socket.mode & 0o777) === 0o600 && (directory.mode & 0o777) === 0o700, "Origin socket permissions are not private");
  proxyProcess = spawn(process.execPath, [proxyScript], { cwd, env: sharedEnv, stdio: ["ignore", "pipe", "pipe"] });
  proxyProcess.stdout.on("data", (chunk) => { proxyLog += chunk.toString(); });
  proxyProcess.stderr.on("data", (chunk) => { proxyLog += chunk.toString(); });
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (proxyProcess.exitCode !== null) throw new Error(`Local proxy exited: ${proxyLog.slice(-500)}`);
    try {
      if ((await fetch(proxyOrigin, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; }
    } catch { /* Starting. */ }
    await delay(250);
  }
  assert(ready, `Local proxy not ready: ${proxyLog.slice(-500)}`);

  const directAuth = await directSocket("/api/auth/sign-up/email", "POST", { name: "Direct", email: "direct@example.invalid", password: "password-12345" });
  assert(directAuth === 403, "Direct socket bypassed auth proxy guard");
  const token = randomBytes(32).toString("hex");
  const bookingPath = `/api/v1/public/booking/${token}/availability?day=2026-10-27`;
  assert((await directSocket(bookingPath)) === 403, "Direct socket bypassed booking proxy guard");

  async function signUp(label) {
    const response = await fetch(`${proxyOrigin}/api/auth/sign-up/email`, {
      method: "POST", headers: { origin: proxyOrigin, "content-type": "application/json",
        "x-auth-client-ip": "203.0.113.99", "x-auth-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99" },
      body: JSON.stringify({ name: label, email: `${label}-${randomBytes(6).toString("hex")}@example.invalid`, password: randomBytes(20).toString("base64url") }),
    });
    assert(response.status === 200, `Proxied sign-up failed: ${response.status}`);
    return (await response.json()).user.id;
  }
  const firstUser = await signUp("first");
  const secondUser = await signUp("second");
  const localAuthHash = createHmac("sha256", authHashKey).update("127.0.0.1").digest("hex");
  const forgedAuthHash = createHmac("sha256", authHashKey).update("203.0.113.99").digest("hex");
  const authRows = await testDb.query("SELECT ip_hash, attempt_count FROM app.auth_ip_limits WHERE action = 'sign-up'");
  assert(authRows.rowCount === 1 && authRows.rows[0].ip_hash === localAuthHash && authRows.rows[0].attempt_count === 2
    && authRows.rows[0].ip_hash !== forgedAuthHash, "Proxy accepted a client-supplied authentication IP");

  const publicResponse = await fetch(`${proxyOrigin}${bookingPath}`, { headers: {
    "x-booking-client-ip": "203.0.113.99", "x-booking-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99",
  } });
  assert(publicResponse.status === 404, `Unknown public link should be 404, got ${publicResponse.status}`);
  assert(publicResponse.headers.get("cache-control") === "no-store" && publicResponse.headers.get("referrer-policy") === "no-referrer", "Public booking cache/referrer headers missing");
  const bookingHash = createHmac("sha256", bookingHashKey).update("127.0.0.1").digest("hex");
  const bookingRows = await testDb.query("SELECT ip_hash FROM app.public_booking_ip_limits");
  assert(bookingRows.rowCount === 1 && bookingRows.rows[0].ip_hash === bookingHash, "Proxy accepted a client-supplied booking IP");
  await fetch(`${proxyOrigin}/book/${token}`);
  await delay(100);
  assert(!proxyLog.includes(token) && !originLog.includes(token) && !proxyLog.includes(authSecret)
    && !proxyLog.includes(bookingSecret) && !proxyLog.includes("/book/"), "Proxy or origin logs exposed a booking token or secret");

  await testDb.query("INSERT INTO app.booking_user_limits (user_id, mutation_count, window_started_at) VALUES ($1, 1, CURRENT_TIMESTAMP - INTERVAL '49 hours'), ($2, 1, CURRENT_TIMESTAMP)", [firstUser, secondUser]);
  await testDb.query("INSERT INTO app.app_user_limits (user_id, request_count, window_started_at) VALUES ($1, 1, CURRENT_TIMESTAMP - INTERVAL '49 hours'), ($2, 1, CURRENT_TIMESTAMP)", [firstUser, secondUser]);
  await testDb.query("UPDATE app.auth_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours' WHERE ip_hash = $1", [localAuthHash]);
  await testDb.query("INSERT INTO app.auth_ip_limits (ip_hash, action, attempt_count) VALUES ($1, 'sign-in', 1)", [randomBytes(32).toString("hex")]);
  await testDb.query("UPDATE app.public_booking_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours' WHERE ip_hash = $1", [bookingHash]);
  await testDb.query("INSERT INTO app.public_booking_ip_limits (ip_hash, request_count) VALUES ($1, 1)", [randomBytes(32).toString("hex")]);

  for (const command of ["prune-public-booking-ip-limits.mjs", "prune-booking-user-limits.mjs", "prune-app-user-limits.mjs", "prune-auth-ip-limits.mjs"]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(command, import.meta.url))], {
      cwd, env: { ...process.env, DATABASE_URL: runtimeTestUrl.toString() }, stdio: "pipe",
    });
    assert(result.status === 0, `${command} failed: ${result.stderr?.toString().slice(-300)}`);
  }
  for (const table of ["booking_user_limits", "app_user_limits"]) {
    const rows = await testDb.query(`SELECT user_id FROM app.${table}`);
    assert(rows.rowCount === 1 && rows.rows[0].user_id === secondUser, `${table} pruning removed fresh rows or retained stale rows`);
  }
  assert((await testDb.query("SELECT 1 FROM app.auth_ip_limits WHERE ip_hash = $1", [localAuthHash])).rowCount === 0, "Auth IP pruning retained old row");
  assert((await testDb.query("SELECT count(*)::int AS count FROM app.auth_ip_limits")).rows[0].count === 1, "Auth IP pruning removed fresh row");
  assert((await testDb.query("SELECT 1 FROM app.public_booking_ip_limits WHERE ip_hash = $1", [bookingHash])).rowCount === 0, "Booking IP pruning retained old row");
  assert((await testDb.query("SELECT count(*)::int AS count FROM app.public_booking_ip_limits")).rows[0].count === 1, "Booking IP pruning removed fresh row");
  console.log("Local proxy integration: trusted headers, socket origin, redacted logs and four pruning jobs passed");
} finally {
  await stop(proxyProcess);
  await stop(originProcess);
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
  await rm(tempDir, { recursive: true, force: true });
}
