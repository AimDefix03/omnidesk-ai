import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const suffix = randomBytes(6).toString("hex");
const sourceName = `omnidesk_scheduled_backup_${suffix}`;
const targetName = `omnidesk_scheduled_restore_${suffix}`;
const image = `omnidesk-backup-test-${suffix}`;
const container = `${image}-cron`;
const volume = `${image}-archives`;
const temp = await mkdtemp(join(tmpdir(), "omnidesk-backup-image-"));
const sourceUrl = new URL(adminUrl);
sourceUrl.pathname = `/${sourceName}`;
const targetUrl = new URL(adminUrl);
targetUrl.pathname = `/${targetName}`;
const runtimeTargetUrl = new URL(runtimeUrl);
runtimeTargetUrl.pathname = `/${targetName}`;
const dbConfig = new URL(adminUrl);
const admin = new pg.Client({ connectionString: adminUrl });
const source = new pg.Client({ connectionString: sourceUrl.toString() });
const target = new pg.Client({ connectionString: targetUrl.toString() });
const runtimeTarget = new pg.Client({ connectionString: runtimeTargetUrl.toString() });
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const marker = `Scheduled Restore ${suffix}`;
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
  await admin.query(`CREATE DATABASE "${sourceName}"`);
  await source.connect();
  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd: root, env: { ...process.env, DATABASE_URL: sourceUrl.toString() }, stdio: "ignore",
  });
  assert(!migration.error && migration.status === 0, "Scheduled backup test migrations failed");
  await source.query("INSERT INTO app.organizations (name, time_zone) VALUES ($1, 'Europe/Rome')", [marker]);

  const example = await readFile(join(root, "ops/backup.cron.example"), "utf8");
  const entries = example.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(entries.length, 1, "Backup cron example must have one job");
  const entry = entries[0].match(/^(\d+) (\d+) \* \* \* \/srv\/omnidesk\/ops\/backup-postgres\.sh$/);
  assert(entry && Number(entry[1]) < 60 && Number(entry[2]) < 24, "Invalid daily backup cron entry");

  await copyFile(join(root, "ops/backup-postgres.sh"), join(temp, "backup-postgres.sh"));
  await writeFile(join(temp, "interrupted-pg-dump.sh"), [
    "#!/bin/sh",
    "[ \"$1\" = '-Fc' ] && [ \"$2\" = '--no-owner' ] && [ \"$3\" = '--file' ] || exit 91",
    "printf 'incomplete' > \"$4\"",
    "parent=$(awk '/^PPid:/ {print $2}' /proc/$$/status)",
    "kill -TERM \"$parent\"",
    "exit 0",
    "",
  ].join("\n"));
  await writeFile(join(temp, "root.cron"), "* * * * * /usr/local/bin/backup-postgres.sh >> /tmp/backup-job.log 2>&1\n", { mode: 0o600 });
  await writeFile(join(temp, "Dockerfile"), [
    "FROM postgres:18.6-alpine3.23", "COPY backup-postgres.sh /usr/local/bin/backup-postgres.sh",
    "COPY interrupted-pg-dump.sh /usr/local/bin/interrupted-pg-dump.sh",
    "COPY root.cron /etc/crontabs/root", "RUN chmod 755 /usr/local/bin/backup-postgres.sh && chmod 600 /etc/crontabs/root", "",
  ].join("\n"));
  await docker("build", "-q", "-t", image, temp);
  try {
    await docker("run", "--rm", image, "/usr/local/bin/backup-postgres.sh");
    assert.fail("Backup preflight accepted missing environment");
  } catch (error) {
    assert.equal(error.code, 78, "Backup preflight did not fail closed");
    assert(String(error.stderr).includes("Backup preflight failed"));
  }
  try {
    await docker("run", "--rm", "-e", "BACKUP_DB_HOST=127.0.0.1", "-e", "BACKUP_DB_PORT=5432",
      "-e", "BACKUP_DB_USER=unused", "-e", "BACKUP_DB_NAME=unused", "-e", "PGPASSWORD=unused",
      "-e", "BACKUP_DIR=/tmp/unsafe", image, "sh", "-c",
      "mkdir -p /tmp/unsafe && chmod 755 /tmp/unsafe && /usr/local/bin/backup-postgres.sh");
    assert.fail("Backup preflight accepted a world-readable directory");
  } catch (error) {
    assert.equal(error.code, 78, "Backup preflight did not reject unsafe permissions");
    assert(String(error.stderr).includes("BACKUP_DIR must have mode 0700"));
  }
  try {
    await docker("run", "--rm", "-e", "BACKUP_DB_HOST=127.0.0.1", "-e", "BACKUP_DB_PORT=5432",
      "-e", "BACKUP_DB_USER=unused", "-e", "BACKUP_DB_NAME=unused", "-e", "PGPASSWORD=unused",
      "-e", "BACKUP_DIR=/tmp/other-owner", image, "sh", "-c",
      "mkdir -p /tmp/other-owner && chown 70:70 /tmp/other-owner && chmod 700 /tmp/other-owner && /usr/local/bin/backup-postgres.sh");
    assert.fail("Backup preflight accepted a directory owned by another user");
  } catch (error) {
    assert.equal(error.code, 78, "Backup preflight did not reject wrong ownership");
    assert(String(error.stderr).includes("BACKUP_DIR must be owned by the backup process user"));
  }
  await docker("run", "--rm", "-e", "BACKUP_DB_HOST=127.0.0.1", "-e", "BACKUP_DB_PORT=1",
    "-e", "BACKUP_DB_USER=unused", "-e", "BACKUP_DB_NAME=unused", "-e", "PGPASSWORD=backup-test-password-sentinel",
    "-e", "BACKUP_DIR=/tmp/failed-backup", image, "sh", "-c",
    "mkdir -m 700 /tmp/failed-backup; if /usr/local/bin/backup-postgres.sh >/tmp/failed.log 2>&1; then exit 1; fi; grep -q 'pg_dump: error:' /tmp/failed.log && test -z \"$(ls -A /tmp/failed-backup)\" && ! grep -q 'Backup created:' /tmp/failed.log && ! grep -q 'backup-test-password-sentinel' /tmp/failed.log");
  await docker("run", "--rm", "-e", "BACKUP_DB_HOST=127.0.0.1", "-e", "BACKUP_DB_PORT=1",
    "-e", "BACKUP_DB_USER=unused", "-e", "BACKUP_DB_NAME=unused", "-e", "PGPASSWORD=unused",
    "-e", "BACKUP_DIR=/tmp/interrupted-backup", image, "sh", "-c",
    "mkdir -m 700 /tmp/interrupted-backup /tmp/fakebin; ln -s /usr/local/bin/interrupted-pg-dump.sh /tmp/fakebin/pg_dump; "
      + "chmod 755 /usr/local/bin/interrupted-pg-dump.sh; "
      + "set +e; PATH=/tmp/fakebin:$PATH /usr/local/bin/backup-postgres.sh >/tmp/interrupted.log 2>&1; result=$?; "
      + "test \"$result\" -eq 143 && test -z \"$(ls -A /tmp/interrupted-backup)\" "
      + "&& ! grep -q 'Backup created:' /tmp/interrupted.log");
  await docker("volume", "create", volume);
  await docker("run", "-d", "--name", container, "--add-host", "host.docker.internal:host-gateway",
    "-v", `${volume}:/backup`, "-e", "BACKUP_DB_HOST=host.docker.internal",
    "-e", `BACKUP_DB_PORT=${dbConfig.port || "5432"}`, "-e", `BACKUP_DB_USER=${decodeURIComponent(dbConfig.username)}`,
    "-e", `BACKUP_DB_NAME=${sourceName}`, "-e", `PGPASSWORD=${decodeURIComponent(dbConfig.password)}`,
    "-e", "BACKUP_DIR=/backup/archives", image, "sh", "-c",
    "mkdir -p /backup/archives && chmod 700 /backup/archives && exec crond -f -l 8");
  let archiveName = "";
  try {
    await waitFor(async () => {
      const state = await docker("inspect", "--format", "{{.State.Running}}", container);
      if (state !== "true") throw new Error("Backup cron container exited");
      const log = await docker("exec", container, "sh", "-c", "cat /tmp/backup-job.log 2>/dev/null || true");
      const match = log.match(/Backup created: (backup-[0-9TZ]+-[a-zA-Z0-9]+\.dump)/);
      if (match) archiveName = match[1];
      return Boolean(match);
    }, "scheduled PostgreSQL backup");
  } catch (error) {
    const log = await docker("exec", container, "sh", "-c", "cat /tmp/backup-job.log 2>/dev/null || true").catch(() => "");
    throw new Error(`${error.message}; missingEnv=${log.includes("Backup preflight failed")}; `
      + `connectionError=${/ECONNREFUSED|could not connect|no route to host/.test(log)}; `
      + `authError=${log.includes("password authentication failed")}`);
  }
  const archivePath = `/backup/archives/${archiveName}`;
  assert.equal(await docker("exec", container, "stat", "-c", "%a", "/backup/archives"), "700");
  assert.equal(await docker("exec", container, "stat", "-c", "%a", archivePath), "600");
  await admin.query(`CREATE DATABASE "${targetName}"`);
  await docker("exec", container, "pg_restore", "--exit-on-error", "--no-owner",
    "-h", "host.docker.internal", "-p", dbConfig.port || "5432",
    "-U", decodeURIComponent(dbConfig.username), "-d", targetName, archivePath);

  await target.connect();
  const result = await target.query(`SELECT
    (SELECT count(*)::int FROM app.organizations WHERE name = $1 AND time_zone = 'Europe/Rome') AS organizations,
    to_regclass('app.appointments') IS NOT NULL AS booking_exists`, [marker]);
  assert.equal(result.rows[0].organizations, 1, "Scheduled backup lost the synthetic organization");
  assert.equal(result.rows[0].booking_exists, true, "Scheduled backup lost the booking schema");
  await runtimeTarget.connect();
  assert.equal((await runtimeTarget.query("SELECT name FROM app.organizations WHERE name = $1", [marker])).rows[0]?.name, marker);
  await assert.rejects(runtimeTarget.query("SELECT * FROM public.pgmigrations"), { code: "42501" });
  console.log("Scheduled PostgreSQL backup passed: private archive, real pg_restore, tenant data and runtime grants");
} finally {
  await docker("rm", "-f", container).catch(() => undefined);
  await docker("volume", "rm", volume).catch(() => undefined);
  await docker("image", "rm", image).catch(() => undefined);
  await runtimeTarget.end().catch(() => undefined);
  await target.end().catch(() => undefined);
  await source.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${targetName}" WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS "${sourceName}" WITH (FORCE)`);
  }
  await admin.end().catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}
