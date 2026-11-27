import assert from "node:assert/strict";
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
const runtimeCheck = fileURLToPath(new URL("check-db-runtime.mjs", import.meta.url));

function migrate(direction, count, expectedError) {
  const result = spawnSync(
    process.execPath,
    [migrationCli, direction, ...(count ? [String(count)] : []), "-m", "db/migrations", "--migrations-schema", "public"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, DATABASE_URL: testUrl.toString() },
      ...(expectedError ? { encoding: "utf8" } : { stdio: "inherit" }),
    },
  );
  if (result.error) throw result.error;
  if (expectedError) {
    assert(result.status === 1 && result.stderr.includes(expectedError), "Expected protected migration rollback to be rejected");
  } else if (result.status !== 0) {
    throw new Error(`migration ${direction} failed`);
  }
}

function verifyRuntime(expectedStatus, expectedMessage, url = runtimeTestUrl) {
  const result = spawnSync(process.execPath, [runtimeCheck], {
    env: { ...process.env, DATABASE_URL: url.toString() },
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert(!output.includes(url.toString()), "Runtime check logged the database connection URL");
  assert.equal(result.status, expectedStatus, output);
  assert(output.includes(expectedMessage), output);
}

try {
  const migrationFiles = (await readdir("db/migrations")).filter((name) => name.endsWith(".mjs")).sort();
  const migrationCount = migrationFiles.length;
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
  verifyRuntime(0, "PostgreSQL runtime permissions verified");
  verifyRuntime(1, "Expected a direct login as omnidesk_app", testUrl);

  await testDb.query("GRANT SELECT (booking_count) ON app.booking_monthly_pending TO omnidesk_app");
  try {
    verifyRuntime(1, "Unexpected column grants for app.booking_monthly_pending");
  } finally {
    await testDb.query("REVOKE SELECT (booking_count) ON app.booking_monthly_pending FROM omnidesk_app");
  }

  await testDb.query("GRANT UPDATE (customer_contact) ON app.appointments TO omnidesk_app");
  try {
    verifyRuntime(1, "Unexpected column grants for app.appointments");
  } finally {
    await testDb.query("REVOKE UPDATE (customer_contact) ON app.appointments FROM omnidesk_app");
  }

  await testDb.query("REVOKE UPDATE (version) ON app.appointments FROM omnidesk_app");
  try {
    verifyRuntime(1, "Unexpected column grants for app.appointments");
  } finally {
    await testDb.query("GRANT UPDATE (version) ON app.appointments TO omnidesk_app");
  }

  await testDb.query("GRANT SELECT ON app.organizations TO omnidesk_app WITH GRANT OPTION");
  try {
    verifyRuntime(1, "Unexpected grant option for app.organizations");
  } finally {
    await testDb.query("REVOKE GRANT OPTION FOR SELECT ON app.organizations FROM omnidesk_app");
  }
  verifyRuntime(0, "PostgreSQL runtime permissions verified");

  const inserted = await runtimeDb.query(
    "INSERT INTO app.organizations (name, time_zone) VALUES ('Grant test', 'Europe/Rome') RETURNING id",
  );
  const read = await runtimeDb.query("SELECT name FROM app.organizations WHERE id = $1", [inserted.rows[0].id]);
  if (read.rows[0]?.name !== "Grant test") throw new Error("runtime role cannot read its permitted table");
  for (const sql of ["SELECT * FROM public.pgmigrations", "TRUNCATE app.organizations", "CREATE TABLE app.forbidden (id integer)",
    "DELETE FROM app.outbox_events WHERE false", "UPDATE app.services SET active = active WHERE false",
    "UPDATE app.organizations SET id = id WHERE false", "UPDATE app.organizations SET created_at = created_at WHERE false",
    "DELETE FROM app.organizations WHERE false",
    "DELETE FROM app.memberships WHERE false", "UPDATE app.memberships SET organization_id = organization_id WHERE false",
    "UPDATE app.memberships SET added_by_user_id = added_by_user_id WHERE false", "DELETE FROM app.knowledge_documents WHERE false",
    "DELETE FROM app.public_booking_links WHERE false", "SELECT * FROM app.booking_monthly_pending",
    "UPDATE app.appointments SET customer_name = customer_name, customer_contact = customer_contact WHERE false",
    "UPDATE app.appointments SET customer_anonymized_at = CURRENT_TIMESTAMP WHERE false",
    "UPDATE app.appointments SET organization_id = organization_id WHERE false",
    "UPDATE app.booking_idempotency SET payload_hash = payload_hash WHERE false",
    "INSERT INTO app.inventory_variants (organization_id, product_id, name, sku, quantity) SELECT gen_random_uuid(), gen_random_uuid(), 'Test', 'A', 999 WHERE false",
    "UPDATE app.inventory_products SET organization_id = organization_id WHERE false",
    "UPDATE app.inventory_variants SET product_id = product_id WHERE false",
    "UPDATE app.inventory_movements SET quantity_after = quantity_after WHERE false",
    "DELETE FROM app.inventory_movements WHERE false",
    "UPDATE app.team_invitations SET role = 'owner' WHERE false",
    "UPDATE app.team_invitations SET recipient_email = recipient_email WHERE false",
    "DELETE FROM app.team_invitations WHERE false",
    "INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count) VALUES (gen_random_uuid(), DATE '2026-01-01', 'confirmed', 5)",
    "UPDATE app.booking_monthly_history SET booking_count = booking_count WHERE false",
    "DELETE FROM app.booking_monthly_history WHERE false"]) {
    try {
      await runtimeDb.query(sql);
      throw new Error(`runtime role unexpectedly executed: ${sql}`);
    } catch (error) {
      if (error.code !== "42501") throw error;
    }
  }

  const secondOrg = (await testDb.query(
    "INSERT INTO app.organizations (name, time_zone) VALUES ('Second grant test', 'America/Los_Angeles') RETURNING id",
  )).rows[0].id;
  const firstOrg = inserted.rows[0].id;
  await testDb.query(
    "INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count) VALUES ($1, DATE '2026-01-01', 'confirmed', 4)",
    [firstOrg],
  );
  await testDb.query(
    "INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count) VALUES ($1, DATE '2026-01-01', 'confirmed', 5), ($2, DATE '2026-01-01', 'confirmed', 5)",
    [firstOrg, secondOrg],
  );
  const separateTenants = (await testDb.query(
    "SELECT count(*)::integer AS count FROM app.booking_monthly_history WHERE month = DATE '2026-01-01' AND status = 'confirmed'",
  )).rows[0].count;
  if (separateTenants !== 2) throw new Error("Monthly history merged tenant keys");
  for (const [sql, expectedCode] of [
    ["INSERT INTO app.booking_monthly_history VALUES ($1, DATE '2026-02-01', 'confirmed', 4)", "23514"],
    ["INSERT INTO app.booking_monthly_pending VALUES ($1, DATE '2026-02-01', 'confirmed', 0)", "23514"],
    ["INSERT INTO app.booking_monthly_history VALUES ($1, DATE '2026-02-02', 'confirmed', 5)", "23514"],
    ["INSERT INTO app.booking_monthly_history VALUES ($1, DATE '2026-02-01', 'unknown', 5)", "23514"],
    ["INSERT INTO app.booking_monthly_history VALUES ($1, DATE '2026-01-01', 'confirmed', 5)", "23505"],
  ]) {
    try {
      await testDb.query(sql, [firstOrg]);
      throw new Error(`Monthly history constraint did not reject: ${sql}`);
    } catch (error) {
      if (error.code !== expectedCode) throw error;
    }
  }
  await runtimeDb.end();

  const revokedUser = (await testDb.query(`INSERT INTO public."user" (name, email, "emailVerified")
    VALUES ('Revoked test member', 'revoked@example.invalid', true) RETURNING id`)).rows[0].id;
  await assert.rejects(testDb.query(`INSERT INTO app.memberships (organization_id, user_id, role, revoked_at)
    VALUES ($1, $2, 'owner', CURRENT_TIMESTAMP)`, [firstOrg, revokedUser]), { code: "23514" });
  await testDb.query(`INSERT INTO app.memberships (organization_id, user_id, role, revoked_at)
    VALUES ($1, $2, 'member', CURRENT_TIMESTAMP)`, [firstOrg, revokedUser]);
  migrate("down", 1, "Cannot remove membership revocation while revoked memberships exist");
  const preserved = await testDb.query(
    "SELECT revoked_at FROM app.memberships WHERE organization_id = $1 AND user_id = $2", [firstOrg, revokedUser],
  );
  assert(preserved.rows[0]?.revoked_at, "Failed rollback reopened revoked access");
  await testDb.query("DELETE FROM app.memberships WHERE organization_id = $1 AND user_id = $2", [firstOrg, revokedUser]);

  const columnGrantMigration = migrationFiles.indexOf("20261124000000_booking_column_grants.mjs");
  assert(columnGrantMigration > 0, "Booking column grant migration is missing");
  migrate("down", migrationCount - columnGrantMigration);
  const rolledBack = await testDb.query(`SELECT
    has_table_privilege('omnidesk_app', 'app.appointments', 'UPDATE') AS appointments,
    has_table_privilege('omnidesk_app', 'app.booking_idempotency', 'UPDATE') AS idempotency`);
  assert(rolledBack.rows[0].appointments && rolledBack.rows[0].idempotency,
    "Column grant rollback did not restore table-level UPDATE");
  migrate("down", columnGrantMigration);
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
