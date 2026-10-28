import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const name = `omnidesk-prune-schedule-${randomBytes(5).toString("hex")}`;
const dbName = `omnidesk_prune_schedule_${randomBytes(6).toString("hex")}`;
const sourceUrl = new URL(adminUrl);
sourceUrl.pathname = `/${dbName}`;
const appUrl = new URL(runtimeUrl);
appUrl.pathname = `/${dbName}`;
appUrl.hostname = "host.docker.internal";
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: sourceUrl.toString() });
const temp = await mkdtemp(join(tmpdir(), "omnidesk-prune-schedule-"));
const context = join(temp, "context");
const cronPath = join(context, "root.cron");
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const commands = ["booking:prune-ip", "booking:prune-users", "app:prune-users", "auth:prune-ip"];
const messages = [
  "Expired public booking IP counters removed: 1",
  "Expired booking user counters removed: 1",
  "Expired application user counters removed: 1",
  "Expired authentication IP counters removed: 1",
];
let adminConnected = false;

async function docker(...args) {
  const { stdout, stderr } = await exec("docker", args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  return (args[0] === "logs" ? `${stdout}${stderr}` : stdout).trim();
}
async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try { if (await check()) return; } catch (error) { lastError = error; }
    await delay(1000);
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await db.connect();
  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd: root, env: { ...process.env, DATABASE_URL: sourceUrl.toString() }, stdio: "ignore",
  });
  assert(!migration.error && migration.status === 0, "Scheduler test migrations failed");

  const users = await db.query(`INSERT INTO public."user" (name, email, "emailVerified")
    VALUES ('Old', $1, true), ('Fresh', $2, true) RETURNING id`,
  [`old-${dbName}@example.invalid`, `fresh-${dbName}@example.invalid`]);
  const [oldUser, freshUser] = users.rows.map((row) => row.id);
  const freshHashes = {};
  for (const table of ["booking_user_limits", "app_user_limits"]) {
    const countColumn = table === "booking_user_limits" ? "mutation_count" : "request_count";
    await db.query(`INSERT INTO app.${table} (user_id, ${countColumn}, window_started_at)
      VALUES ($1, 1, CURRENT_TIMESTAMP - INTERVAL '49 hours'), ($2, 1, CURRENT_TIMESTAMP)`, [oldUser, freshUser]);
  }
  for (const table of ["public_booking_ip_limits", "auth_ip_limits"]) {
    const oldHash = randomBytes(32).toString("hex");
    const freshHash = randomBytes(32).toString("hex");
    freshHashes[table] = freshHash;
    if (table === "auth_ip_limits") {
      await db.query(`INSERT INTO app.auth_ip_limits (ip_hash, action, attempt_count, window_started_at)
        VALUES ($1, 'sign-in', 1, CURRENT_TIMESTAMP - INTERVAL '49 hours'), ($2, 'sign-in', 1, CURRENT_TIMESTAMP)`, [oldHash, freshHash]);
    } else {
      await db.query(`INSERT INTO app.public_booking_ip_limits (ip_hash, request_count, window_started_at)
        VALUES ($1, 1, CURRENT_TIMESTAMP - INTERVAL '49 hours'), ($2, 1, CURRENT_TIMESTAMP)`, [oldHash, freshHash]);
    }
  }

  const example = await readFile(join(root, "ops/prune-limits.cron.example"), "utf8");
  const entries = example.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(entries.length, commands.length, "Cron example must contain four jobs");
  for (let index = 0; index < commands.length; index += 1) {
    const match = entries[index].match(/^(\d+) (\d+) \* \* \* cd \/srv\/omnidesk && npm run ([a-z:-]+)$/);
    assert(match, `Invalid daily cron entry ${index + 1}`);
    assert(Number(match[1]) < 60 && Number(match[2]) < 24, "Cron time is out of range");
    assert.equal(match[3], commands[index], `Unexpected cron job ${index + 1}`);
  }
  await mkdir(join(context, "scripts"), { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) await copyFile(join(root, file), join(context, file));
  for (const file of ["prune-public-booking-ip-limits.mjs", "prune-booking-user-limits.mjs",
    "prune-app-user-limits.mjs", "prune-auth-ip-limits.mjs"]) {
    await copyFile(join(root, "scripts", file), join(context, "scripts", file));
  }
  await writeFile(join(context, "Dockerfile"), [
    "FROM node:24-alpine", "WORKDIR /app", "COPY package.json package-lock.json ./",
    "RUN npm ci --omit=dev --ignore-scripts", "COPY scripts/ ./scripts/",
    "COPY root.cron /etc/crontabs/root", "RUN chmod 600 /etc/crontabs/root", "",
  ].join("\n"));
  await writeFile(cronPath, `${commands.map((command) =>
    `* * * * * cd /app && npm run ${command} >> /tmp/prune.log 2>&1`).join("\n")}\n`, { mode: 0o600 });
  await docker("build", "-q", "-t", name, context);
  await docker("run", "-d", "--name", name, "--add-host", "host.docker.internal:host-gateway",
    "-e", `DATABASE_URL=${appUrl.toString()}`,
    name, "crond", "-f", "-l", "8");
  try {
    await waitFor(async () => {
      const state = await docker("inspect", "--format", "{{.State.Running}}", name);
      if (state !== "true") throw new Error("Cron container exited");
      const log = await docker("exec", name, "sh", "-c", "cat /tmp/prune.log 2>/dev/null || true");
      return messages.every((message) => log.includes(message));
    }, "four scheduled prune jobs");
  } catch (error) {
    const appLog = await docker("exec", name, "sh", "-c", "cat /tmp/prune.log 2>/dev/null || true").catch(() => "");
    const cronLog = await docker("logs", name).catch(() => "");
    throw new Error(`${error.message}; jobResults=${messages.map((message) => appLog.includes(message))}; `
      + `cronStarted=${cronLog.includes("crond")}; missingDbUrl=${appLog.includes("DATABASE_URL is required")}; `
      + `connectionError=${/ECONNREFUSED|ENOTFOUND|ETIMEDOUT/.test(appLog)}; authError=${appLog.includes("password authentication failed")}`);
  }
  for (const table of ["public_booking_ip_limits", "booking_user_limits", "app_user_limits", "auth_ip_limits"]) {
    const result = await db.query(`SELECT count(*)::int AS count FROM app.${table}`);
    assert.equal(result.rows[0].count, 1, `${table} did not preserve only the fresh counter`);
  }
  for (const table of ["booking_user_limits", "app_user_limits"]) {
    const result = await db.query(`SELECT user_id FROM app.${table}`);
    assert.equal(result.rows[0].user_id, freshUser, `${table} retained the old user's counter`);
  }
  for (const table of ["public_booking_ip_limits", "auth_ip_limits"]) {
    const result = await db.query(`SELECT ip_hash FROM app.${table}`);
    assert.equal(result.rows[0].ip_hash, freshHashes[table], `${table} retained an old IP counter`);
  }
  console.log("Cron scheduler passed: four jobs ran and kept fresh counters in an isolated PostgreSQL database");
} finally {
  await docker("rm", "-f", name).catch(() => undefined);
  await docker("image", "rm", name).catch(() => undefined);
  await db.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}
