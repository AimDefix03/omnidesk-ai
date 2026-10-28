import assert from "node:assert/strict";
import { spawn, spawnSync, execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");
const name = `omnidesk_caddy_next_${randomBytes(6).toString("hex")}`;
const sourceUrl = new URL(adminUrl);
sourceUrl.pathname = `/${name}`;
const appUrl = new URL(runtimeUrl);
appUrl.pathname = `/${name}`;
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: sourceUrl.toString() });
const authSecret = randomBytes(32).toString("hex");
const bookingSecret = randomBytes(32).toString("hex");
const authHashKey = randomBytes(32).toString("hex");
const bookingHashKey = randomBytes(32).toString("hex");
const token = randomBytes(32).toString("hex");
const temp = await mkdtemp(join(tmpdir(), "omnidesk-caddy-next-"));
const caddyfile = join(temp, "Caddyfile");
const startScript = fileURLToPath(new URL("../ops/start-caddy.sh", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
let adminConnected = false;
let app;

async function docker(...args) {
  const { stdout, stderr } = await exec("docker", args, { timeout: 60_000 });
  return (args[0] === "logs" ? `${stdout}${stderr}` : stdout).trim();
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}
async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if (await check()) return;
    } catch (error) { lastError = error; }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}
async function stop(child) {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(5000)]);
  }
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${name}"`);
  await db.connect();
  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd: root, env: { ...process.env, DATABASE_URL: sourceUrl.toString() }, stdio: "ignore",
  });
  assert(!migration.error && migration.status === 0, "Caddy/Next test migrations failed");

  const nextPort = await freePort();
  const caddyPort = await freePort();
  const base = `http://127.0.0.1:${caddyPort}`;
  const original = await readFile(fileURLToPath(new URL("../ops/Caddyfile.example", import.meta.url)), "utf8");
  const upstream = "unix//run/omnidesk/origin.sock";
  assert(original.includes(upstream), "Expected Unix upstream is missing from Caddy template");
  await writeFile(caddyfile, original.replace(upstream, `host.docker.internal:${nextPort}`), { mode: 0o600 });

  app = spawn(process.execPath, [nextCli, "start", "-p", String(nextPort), "-H", "0.0.0.0"], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: appUrl.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: base, AUTH_VERIFICATION_MODE: "off", PUBLIC_BOOKING_ENABLED: "true",
      AUTH_RATE_LIMIT_ENABLED: "true", AUTH_PROXY_SECRET: authSecret, AUTH_IP_HASH_KEY: authHashKey,
      PUBLIC_BOOKING_PROXY_SECRET: bookingSecret, PUBLIC_BOOKING_IP_HASH_KEY: bookingHashKey },
    stdio: "ignore",
  });
  await waitFor(async () => {
    if (app.exitCode !== null) throw new Error("Next exited");
    return (await fetch(`http://127.0.0.1:${nextPort}`, { signal: AbortSignal.timeout(1000) })).ok;
  }, "Next");

  await docker("run", "-d", "--name", name, "--add-host", "host.docker.internal:host-gateway",
    "-p", `127.0.0.1:${caddyPort}:8080`, "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`,
    "-e", "OMNIDESK_SITE_ADDRESS=:8080", "-e", `AUTH_PROXY_SECRET=${authSecret}`,
    "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`,
    "caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh");
  await waitFor(async () => (await fetch(base, { signal: AbortSignal.timeout(1000) })).ok, "Caddy");

  const email = `proxy-${randomBytes(5).toString("hex")}@example.invalid`;
  const signUpBody = JSON.stringify({ name: "Proxy Test", email, password: randomBytes(20).toString("base64url") });
  const direct = await fetch(`http://127.0.0.1:${nextPort}/api/auth/sign-up/email`, {
    method: "POST", headers: { origin: base, "content-type": "application/json" }, body: signUpBody,
  });
  assert.equal(direct.status, 403, "Direct origin bypassed the auth guard");
  const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST", headers: { origin: base, "content-type": "application/json",
      "x-auth-client-ip": "203.0.113.99", "x-auth-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99" },
    body: signUpBody,
  });
  assert.equal(signUp.status, 200, `Caddy signup returned ${signUp.status}`);
  assert((await signUp.json()).user.id, "Caddy signup did not create a user");
  const authRows = await db.query("SELECT ip_hash FROM app.auth_ip_limits WHERE action = 'sign-up'");
  const forgedHash = createHmac("sha256", authHashKey).update("203.0.113.99").digest("hex");
  assert.equal(authRows.rowCount, 1);
  assert.notEqual(authRows.rows[0].ip_hash, forgedHash, "App trusted a spoofed auth IP");

  const bookingPath = `/api/v1/public/booking/${token}/availability?day=2026-10-28`;
  const directBooking = await fetch(`http://127.0.0.1:${nextPort}${bookingPath}`);
  assert.equal(directBooking.status, 403, "Direct origin bypassed the booking guard");
  const booking = await fetch(`${base}${bookingPath}`, { headers: {
    "x-booking-client-ip": "203.0.113.99", "x-booking-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99",
  } });
  assert.equal(booking.status, 404, "Unknown public link should return 404 through Caddy");
  assert(booking.headers.get("cache-control")?.split(",").map((value) => value.trim()).every((value) => value === "no-store"));
  assert(booking.headers.get("referrer-policy")?.split(",").map((value) => value.trim()).every((value) => value === "no-referrer"));
  const bookingRows = await db.query("SELECT ip_hash FROM app.public_booking_ip_limits");
  const forgedBookingHash = createHmac("sha256", bookingHashKey).update("203.0.113.99").digest("hex");
  assert.equal(bookingRows.rowCount, 1);
  assert.notEqual(bookingRows.rows[0].ip_hash, forgedBookingHash, "App trusted a spoofed booking IP");
  const logs = await docker("logs", name);
  assert(!logs.includes(token) && !logs.includes(authSecret) && !logs.includes(bookingSecret), "Caddy logs exposed token or secret");
  assert(!logs.includes("203.0.113.99"), "Caddy logs exposed spoofed IP");
  console.log("Caddy + Next/PostgreSQL passed: auth and booking guards, IP spoofing, headers and redacted logs");
} finally {
  await docker("rm", "-f", name).catch(() => undefined);
  await stop(app);
  await db.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}
