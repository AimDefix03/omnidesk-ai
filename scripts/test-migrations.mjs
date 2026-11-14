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
  const grants = await runtimeDb.query(
    `SELECT current_user AS role,
            has_schema_privilege(current_user, 'app', 'USAGE') AS app_usage,
            has_schema_privilege(current_user, 'app', 'CREATE') AS app_create,
            has_table_privilege(current_user, 'app.organizations', 'SELECT') AS organization_select,
            has_table_privilege(current_user, 'app.organizations', 'INSERT') AS organization_insert,
            has_table_privilege(current_user, 'app.organizations', 'UPDATE') AS organization_update,
            has_table_privilege(current_user, 'app.organizations', 'DELETE') AS organization_delete,
            has_table_privilege(current_user, 'app.organizations', 'TRUNCATE') AS organization_truncate,
            has_table_privilege(current_user, 'public.pgmigrations', 'SELECT') AS migration_history_read`,
  );
  const policy = grants.rows[0];
  if (policy.role !== "omnidesk_app" || !policy.app_usage || policy.app_create || !policy.organization_select || !policy.organization_insert || policy.organization_update || policy.organization_delete || policy.organization_truncate || policy.migration_history_read) {
    throw new Error("runtime database grants are not least-privilege");
  }
  const identityAiGrants = (await runtimeDb.query(`SELECT
    has_table_privilege(current_user, 'app.memberships', 'SELECT') AS membership_select,
    has_table_privilege(current_user, 'app.memberships', 'INSERT') AS membership_insert,
    has_table_privilege(current_user, 'app.memberships', 'UPDATE') AS membership_update,
    has_table_privilege(current_user, 'app.memberships', 'DELETE') AS membership_delete,
    has_table_privilege(current_user, 'app.knowledge_documents', 'SELECT') AS knowledge_select,
    has_table_privilege(current_user, 'app.knowledge_documents', 'INSERT') AS knowledge_insert,
    has_table_privilege(current_user, 'app.knowledge_documents', 'UPDATE') AS knowledge_update,
    has_table_privilege(current_user, 'app.knowledge_documents', 'DELETE') AS knowledge_delete,
    has_table_privilege(current_user, 'app.ai_daily_usage', 'INSERT') AS usage_insert,
    has_table_privilege(current_user, 'app.ai_daily_usage', 'UPDATE') AS usage_update,
    has_table_privilege(current_user, 'app.ai_request_audit', 'INSERT') AS audit_insert,
    has_table_privilege(current_user, 'app.ai_request_audit', 'UPDATE') AS audit_update,
    has_table_privilege(current_user, 'app.ai_help_requests', 'DELETE') AS help_delete`)).rows[0];
  const expectedIdentityAiGrants = {
    membership_select: true, membership_insert: true, membership_update: true, membership_delete: false,
    knowledge_select: true, knowledge_insert: true, knowledge_update: true, knowledge_delete: false,
    usage_insert: true, usage_update: true, audit_insert: true, audit_update: true, help_delete: false,
  };
  for (const [privilege, expected] of Object.entries(expectedIdentityAiGrants)) {
    if (identityAiGrants[privilege] !== expected) throw new Error(`Unexpected runtime identity/AI grant: ${privilege}`);
  }
  const bookingGrants = (await runtimeDb.query(`SELECT
    has_table_privilege(current_user, 'app.services', 'UPDATE') AS service_update,
    has_table_privilege(current_user, 'app.services', 'DELETE') AS service_delete,
    has_table_privilege(current_user, 'app.staff', 'UPDATE') AS staff_update,
    has_table_privilege(current_user, 'app.staff', 'DELETE') AS staff_delete,
    has_table_privilege(current_user, 'app.staff_services', 'UPDATE') AS assignment_update,
    has_table_privilege(current_user, 'app.staff_services', 'DELETE') AS assignment_delete,
    has_table_privilege(current_user, 'app.weekly_hours', 'UPDATE') AS hours_update,
    has_table_privilege(current_user, 'app.weekly_hours', 'DELETE') AS hours_delete,
    has_table_privilege(current_user, 'app.staff_closures', 'UPDATE') AS closure_update,
    has_table_privilege(current_user, 'app.staff_closures', 'DELETE') AS closure_delete,
    has_table_privilege(current_user, 'app.appointments', 'UPDATE') AS appointment_update,
    has_table_privilege(current_user, 'app.appointments', 'DELETE') AS appointment_delete,
    has_table_privilege(current_user, 'app.booking_idempotency', 'UPDATE') AS idempotency_update,
    has_table_privilege(current_user, 'app.booking_idempotency', 'DELETE') AS idempotency_delete,
    has_table_privilege(current_user, 'app.outbox_events', 'UPDATE') AS outbox_update,
    has_table_privilege(current_user, 'app.outbox_events', 'DELETE') AS outbox_delete,
    has_table_privilege(current_user, 'app.public_booking_links', 'SELECT') AS public_link_select,
    has_table_privilege(current_user, 'app.public_booking_links', 'INSERT') AS public_link_insert,
    has_table_privilege(current_user, 'app.public_booking_links', 'UPDATE') AS public_link_update,
    has_table_privilege(current_user, 'app.public_booking_links', 'DELETE') AS public_link_delete`)).rows[0];
  const expectedBookingGrants = {
    service_update: false, service_delete: false, staff_update: true, staff_delete: false,
    assignment_update: false, assignment_delete: false, hours_update: false, hours_delete: true,
    closure_update: false, closure_delete: true, appointment_update: true, appointment_delete: false,
    idempotency_update: true, idempotency_delete: false, outbox_update: true, outbox_delete: false,
    public_link_select: true, public_link_insert: true, public_link_update: true, public_link_delete: false,
  };
  for (const [privilege, expected] of Object.entries(expectedBookingGrants)) {
    if (bookingGrants[privilege] !== expected) throw new Error(`Unexpected runtime booking grant: ${privilege}`);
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
