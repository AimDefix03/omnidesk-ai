import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("MIGRATION_DATABASE_URL and DATABASE_URL are required");

const suffix = randomBytes(6).toString("hex");
const sourceName = `omnidesk_backup_source_${suffix}`;
const targetName = `omnidesk_backup_target_${suffix}`;
const marker = `Restore ${suffix}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));

function databaseUrl(base, name) {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, maxBuffer: 20_000_000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.includes("pg_dump") ? "pg_dump" : args.includes("pg_restore") ? "pg_restore" : "migration"} failed (exit ${result.status ?? "unknown"})`);
  }
  return result.stdout;
}

const admin = new Client({ connectionString: adminUrl });
const source = new Client({ connectionString: databaseUrl(adminUrl, sourceName) });
const target = new Client({ connectionString: databaseUrl(adminUrl, targetName) });
const runtimeTarget = new Client({ connectionString: databaseUrl(runtimeUrl, targetName) });
let adminConnected = false;

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${sourceName}"`);
  await source.connect();

  run(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    env: { ...process.env, DATABASE_URL: databaseUrl(adminUrl, sourceName) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await source.query(await readFile(new URL("../ops/pilot-single-organization.sql", import.meta.url), "utf8"));
  await source.query("INSERT INTO app.organizations (name, time_zone) VALUES ($1, 'Europe/Rome')", [marker]);

  const archive = run("docker", ["compose", "exec", "-T", "postgres", "pg_dump", "-U", "omnidesk", "-Fc", "-d", sourceName]);
  assert(archive.length > 0, "pg_dump produced an empty archive");
  await admin.query(`CREATE DATABASE "${targetName}"`);
  run("docker", ["compose", "exec", "-T", "postgres", "pg_restore", "-U", "omnidesk", "--exit-on-error", "--no-owner", "-d", targetName], {
    input: archive,
  });

  await target.connect();
  const migrationCount = (await readdir("db/migrations")).filter((name) => name.endsWith(".mjs")).length;
  const restored = await target.query(
    "SELECT (SELECT count(*)::int FROM public.pgmigrations) AS migrations, (SELECT count(*)::int FROM app.organizations WHERE name = $1 AND time_zone = 'Europe/Rome') AS organizations, to_regclass('app.appointments') IS NOT NULL AS booking_exists",
    [marker],
  );
  assert.equal(restored.rows[0].migrations, migrationCount);
  assert.equal(restored.rows[0].organizations, 1);
  assert.equal(restored.rows[0].booking_exists, true);

  await runtimeTarget.connect();
  const allowed = await runtimeTarget.query("SELECT name FROM app.organizations WHERE name = $1", [marker]);
  assert.equal(allowed.rows[0]?.name, marker);
  await assert.rejects(runtimeTarget.query("SELECT * FROM public.pgmigrations"), { code: "42501" });
  await assert.rejects(
    runtimeTarget.query("INSERT INTO app.organizations (name, time_zone) VALUES ($1, 'Europe/Rome')", [`Other ${marker}`]),
    { code: "23505", constraint: "pilot_single_organization" },
  );

  console.log("Isolated PostgreSQL pg_dump/pg_restore: schema, tenant data, runtime grants and pilot limit passed");
} finally {
  await runtimeTarget.end().catch(() => undefined);
  await target.end().catch(() => undefined);
  await source.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${targetName}" WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS "${sourceName}" WITH (FORCE)`);
  }
  await admin.end().catch(() => undefined);
}
