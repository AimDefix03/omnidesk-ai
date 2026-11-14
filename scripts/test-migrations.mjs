import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !runtimeDatabaseUrl) {
  throw new Error("MIGRATION_DATABASE_URL and DATABASE_URL are required for the isolated migration test");
}

const databaseName = `omnidesk_migration_test_${randomBytes(6).toString("hex")}`;
const testUrl = new URL(databaseUrl);
testUrl.pathname = `/${databaseName}`;
const runtimeTestUrl = new URL(runtimeDatabaseUrl);
runtimeTestUrl.pathname = `/${databaseName}`;
const admin = new Client({ connectionString: databaseUrl });
const testDb = new Client({ connectionString: testUrl.toString() });
const runtimeDb = new Client({ connectionString: runtimeTestUrl.toString() });
let adminConnected = false;
const migrationCli = fileURLToPath(
  new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url),
);

function migrate(direction, count) {
  const result = spawnSync(
    process.execPath,
    [migrationCli, direction, ...(count ? [String(count)] : []), "-m", "db/migrations", "--migrations-schema", "public"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, DATABASE_URL: testUrl.toString() },
      stdio: "inherit",
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(`migration ${direction} failed`);
  }
}

try {
  const migrationCount = (await readdir("db/migrations")).filter((name) => name.endsWith(".mjs")).length;
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await testDb.connect();

  migrate("up");
  const afterUp = await testDb.query(
    "SELECT to_regnamespace('app') IS NOT NULL AS schema_exists, to_regclass('app.organizations') IS NOT NULL AS organizations_exists, to_regclass('app.memberships') IS NOT NULL AS memberships_exists, to_regclass('public.user') IS NOT NULL AS auth_user_exists, (SELECT count(*)::int FROM public.pgmigrations) AS migration_count",
  );
  if (!afterUp.rows[0].schema_exists || !afterUp.rows[0].organizations_exists || !afterUp.rows[0].memberships_exists || !afterUp.rows[0].auth_user_exists || afterUp.rows[0].migration_count !== migrationCount) {
    throw new Error("up migrations did not create the expected schema and history");
  }

  await runtimeDb.connect();
  const grants = (await runtimeDb.query(`SELECT current_user AS role,
    has_schema_privilege(current_user, 'app', 'USAGE') AS app_usage,
    has_schema_privilege(current_user, 'app', 'CREATE') AS app_create,
    has_schema_privilege(current_user, 'public', 'USAGE') AS public_usage,
    has_schema_privilege(current_user, 'public', 'CREATE') AS public_create`)).rows[0];
  if (grants.role !== "omnidesk_app" || !grants.app_usage || grants.app_create ||
      !grants.public_usage || grants.public_create) {
    throw new Error("runtime database schema grants are not least-privilege");
  }
  const expectedTablePrivileges = new Map([
    ["app.ai_daily_usage", "SELECT,INSERT,UPDATE"],
    ["app.ai_help_requests", "SELECT,INSERT,UPDATE"],
    ["app.ai_request_audit", "SELECT,INSERT,UPDATE"],
    ["app.app_user_limits", "SELECT,INSERT,UPDATE,DELETE"],
    ["app.appointments", "SELECT,INSERT,UPDATE"],
    ["app.auth_ip_limits", "SELECT,INSERT,UPDATE,DELETE"],
    ["app.booking_idempotency", "SELECT,INSERT,UPDATE"],
    ["app.booking_user_limits", "SELECT,INSERT,UPDATE,DELETE"],
    ["app.knowledge_documents", "SELECT,INSERT,UPDATE"],
    ["app.memberships", "SELECT,INSERT,UPDATE"],
    ["app.organizations", "SELECT,INSERT"],
    ["app.outbox_events", "SELECT,INSERT,UPDATE"],
    ["app.public_booking_ip_limits", "SELECT,INSERT,UPDATE,DELETE"],
    ["app.public_booking_links", "SELECT,INSERT,UPDATE"],
    ["app.services", "SELECT,INSERT"],
    ["app.staff", "SELECT,INSERT,UPDATE"],
    ["app.staff_closures", "SELECT,INSERT,DELETE"],
    ["app.staff_services", "SELECT,INSERT"],
    ["app.weekly_hours", "SELECT,INSERT,DELETE"],
    ["public.account", "SELECT,INSERT,UPDATE,DELETE"],
    ["public.pgmigrations", ""],
    ["public.session", "SELECT,INSERT,UPDATE,DELETE"],
    ["public.user", "SELECT,INSERT,UPDATE,DELETE"],
    ["public.verification", "SELECT,INSERT,UPDATE,DELETE"],
  ]);
  const tableGrants = await runtimeDb.query(`SELECT n.nspname || '.' || c.relname AS table_name,
    array_to_string(ARRAY(
      SELECT right_name FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE',
        'TRUNCATE', 'REFERENCES', 'TRIGGER']::text[]) WITH ORDINALITY AS rights(right_name, position)
      WHERE has_table_privilege(current_user, c.oid, right_name)
      ORDER BY position
    ), ',') AS privileges
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('app', 'public') AND c.relkind IN ('r', 'p')
    ORDER BY table_name`);
  if (tableGrants.rows.length !== expectedTablePrivileges.size) {
    throw new Error(`Unexpected runtime table inventory: ${tableGrants.rows.length} tables`);
  }
  for (const row of tableGrants.rows) {
    const expected = expectedTablePrivileges.get(row.table_name);
    if (expected === undefined || row.privileges !== expected) {
      throw new Error(`Unexpected runtime table grants for ${row.table_name}: ${row.privileges}`);
    }
  }
  const inserted = await runtimeDb.query(
    "INSERT INTO app.organizations (name, time_zone) VALUES ('Grant test', 'Europe/Rome') RETURNING id",
  );
  const read = await runtimeDb.query("SELECT name FROM app.organizations WHERE id = $1", [inserted.rows[0].id]);
  if (read.rows[0]?.name !== "Grant test") throw new Error("runtime role cannot read its permitted table");
  for (const sql of ["SELECT * FROM public.pgmigrations", "TRUNCATE app.organizations", "CREATE TABLE app.forbidden (id integer)",
    "DELETE FROM app.outbox_events WHERE false", "UPDATE app.services SET active = active WHERE false",
    "UPDATE app.organizations SET name = name WHERE false", "DELETE FROM app.organizations WHERE false",
    "DELETE FROM app.memberships WHERE false", "DELETE FROM app.knowledge_documents WHERE false",
    "DELETE FROM app.public_booking_links WHERE false"]) {
    try {
      await runtimeDb.query(sql);
      throw new Error(`runtime role unexpectedly executed: ${sql}`);
    } catch (error) {
      if (error.code !== "42501") throw error;
    }
  }
  await runtimeDb.end();

  migrate("down", migrationCount);
  const afterDown = await testDb.query(
    "SELECT to_regnamespace('app') IS NOT NULL AS schema_exists, to_regclass('public.user') IS NOT NULL AS auth_user_exists, (SELECT count(*)::int FROM public.pgmigrations) AS migration_count",
  );
  if (afterDown.rows[0].schema_exists || afterDown.rows[0].auth_user_exists || afterDown.rows[0].migration_count !== 0) {
    throw new Error("down migrations did not restore the expected schema state");
  }

  console.log("Isolated PostgreSQL migration up/down: passed");
} finally {
  await runtimeDb.end().catch(() => undefined);
  await testDb.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  }
  await admin.end().catch(() => undefined);
}
