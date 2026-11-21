import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { previewMaintenance } from "./lib/maintenance-preview.mjs";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");

const databaseName = `omnidesk_retention_test_${randomBytes(6).toString("hex")}`;
const restoredName = `omnidesk_retention_test_${randomBytes(6).toString("hex")}`;
const previewRole = `omnidesk_preview_test_${randomBytes(6).toString("hex")}`;
let previewRoleCreated = false;
const roleSuffix = randomBytes(6).toString("hex");
const maintenanceOwner = `omnidesk_owner_test_${roleSuffix}`;
const maintenanceGroup = `omnidesk_execute_test_${roleSuffix}`;
const maintenanceLogin = `omnidesk_login_test_${roleSuffix}`;
const maintenancePassword = randomBytes(24).toString("hex");
const maintenanceRoles = [];
const isolatedAdminUrl = new URL(adminUrl);
const isolatedRuntimeUrl = new URL(runtimeUrl);
isolatedAdminUrl.pathname = `/${databaseName}`;
isolatedRuntimeUrl.pathname = `/${databaseName}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
let adminConnected = false;
let dbConnected = false;
let operator;

function maintenanceUrl(database) {
  const url = new URL(adminUrl);
  url.username = maintenanceLogin;
  url.password = maintenancePassword;
  url.pathname = `/${database}`;
  return url.toString();
}

async function installMaintenance(client) {
  const sql = await readFile(new URL("../ops/install-booking-retention.sql", import.meta.url), "utf8");
  await client.query(sql.replaceAll("omnidesk_retention_owner", maintenanceOwner)
    .replaceAll("omnidesk_retention_execute", maintenanceGroup));
}

async function authorizeMaintenance(client, organizationId) {
  await client.query(`INSERT INTO retention.authorized_login (role_oid, role_name, organization_id)
    SELECT oid, rolname, $1 FROM pg_roles WHERE rolname = $2`, [organizationId, maintenanceLogin]);
}

async function applyRetention(client, organizationId, expectedCount) {
  const { rows: [result] } = await client.query(
    "SELECT * FROM retention.apply_booking_retention($1, $2)", [organizationId, expectedCount],
  );
  return { removedCount: result.removed_count, blockedCount: result.blocked_count };
}

function postgresTool(command, database, input) {
  const url = new URL(adminUrl);
  const result = spawnSync("docker", ["run", "--rm", "-i", "--network", "host", "-e", "PGPASSWORD",
    "postgres:18.6-alpine3.23", command,
    "-h", process.platform === "darwin" ? "host.docker.internal" : url.hostname,
    "-p", url.port || "5432", "-U", decodeURIComponent(url.username), "-d", database,
    ...(command === "pg_dump" ? ["-Fc"] : ["--exit-on-error", "--no-owner"])], {
    input, env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) }, maxBuffer: 20_000_000,
  });
  assert.equal(result.status, 0, `${command} isolated retention backup failed`);
  return result.stdout;
}

async function catalog(organizationId, userId) {
  const service = (await db.query(
    "INSERT INTO app.services (organization_id, name, duration_minutes, price_cents, created_by_user_id) VALUES ($1, 'Taglio', 30, 2000, $2) RETURNING id",
    [organizationId, userId],
  )).rows[0].id;
  const staff = (await db.query(
    "INSERT INTO app.staff (organization_id, display_name, created_by_user_id) VALUES ($1, 'Operatore', $2) RETURNING id",
    [organizationId, userId],
  )).rows[0].id;
  await db.query("INSERT INTO app.staff_services (organization_id, staff_id, service_id) VALUES ($1, $2, $3)", [organizationId, staff, service]);
  return { service, staff };
}

async function appointments(organizationId, userId, catalogIds, firstStart, count, status = "confirmed") {
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const startsAt = new Date(firstStart.getTime() + index * 30 * 60_000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60_000);
    const row = await db.query(
      `INSERT INTO app.appointments
         (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact,
          status, created_by_user_id, cancelled_at)
       VALUES ($1, $2, $3, $4, $5, 'Cliente sintetico', 'cliente@example.invalid', $6, $7,
         CASE WHEN $6::text = 'cancelled' THEN $4::timestamptz ELSE NULL END) RETURNING id`,
      [organizationId, catalogIds.service, catalogIds.staff, startsAt, endsAt, status, userId],
    );
    ids.push(row.rows[0].id);
  }
  return ids;
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await db.connect();
  dbConnected = true;
  const migrated = spawnSync(process.execPath,
    [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"],
    { cwd: root, env: { ...process.env, DATABASE_URL: isolatedAdminUrl.toString() }, stdio: "ignore" });
  assert.equal(migrated.status, 0, "Isolated migrations failed");

  const userId = (await db.query(
    `INSERT INTO public."user" (name, email, "emailVerified") VALUES ('Owner', $1, true) RETURNING id`,
    [`owner-${randomBytes(4).toString("hex")}@example.invalid`],
  )).rows[0].id;
  const orgA = (await db.query("INSERT INTO app.organizations (name, time_zone) VALUES ('A', 'Europe/Rome') RETURNING id")).rows[0].id;
  const orgB = (await db.query("INSERT INTO app.organizations (name, time_zone) VALUES ('B', 'America/Los_Angeles') RETURNING id")).rows[0].id;
  await db.query("INSERT INTO app.memberships (organization_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'owner')", [orgA, orgB, userId]);
  const catalogA = await catalog(orgA, userId);
  const catalogB = await catalog(orgB, userId);
  const now = new Date();
  const eligible = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1, 0, 30));
  const expired = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 16, 1, 0, 30));
  const recent = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 30));
  const eligibleA = await appointments(orgA, userId, catalogA, eligible, 6);
  await appointments(orgA, userId, catalogA, new Date(eligible.getTime() + 86400000), 4, "cancelled");
  await appointments(orgA, userId, catalogA, expired, 5);
  await appointments(orgA, userId, catalogA, recent, 1);
  await appointments(orgB, userId, catalogB, eligible, 5);
  await db.query(`INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count)
    VALUES ($1, $2::date, 'cancelled', 8)`, [orgA, expired.toISOString().slice(0, 10)]);
  await db.query(`INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count)
    VALUES ($1, $2::date, 'confirmed', 7)`, [orgA, expired.toISOString().slice(0, 10)]);
  const link = (await db.query(`INSERT INTO app.public_booking_links
    (organization_id, token_hash, created_by_user_id, expires_at)
    VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '30 days') RETURNING id`,
    [orgA, randomBytes(32).toString("hex"), userId])).rows[0].id;
  await db.query("UPDATE app.appointments SET public_booking_link_id = $1 WHERE organization_id = $2", [link, orgA]);
  await db.query(`INSERT INTO app.booking_idempotency
    (organization_id, actor_user_id, idempotency_key, payload_hash, appointment_id)
    VALUES ($1, $2, $3, $4, $5)`, [orgA, userId, randomUUID(), randomBytes(32).toString("hex"), eligibleA[0]]);
  const pending = (await db.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, status)
    VALUES ($1, $2, 'appointment.created', 'processing') RETURNING id`, [orgA, eligibleA[0]])).rows[0].id;
  const waiting = (await db.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, status)
    VALUES ($1, $2, 'appointment.created', 'pending') RETURNING id`, [orgA, eligibleA[1]])).rows[0].id;
  async function snapshot(client = db) {
    const result = {};
    for (const table of ["appointments", "outbox_events", "booking_idempotency", "public_booking_links", "booking_monthly_pending", "booking_monthly_history"]) {
      result[table] = (await client.query(`SELECT row_to_json(t) AS row FROM app.${table} t ORDER BY row_to_json(t)::text`)).rows;
    }
    return result;
  }
  const original = await snapshot();
  const archive = postgresTool("pg_dump", databaseName);
  const roleSql = await readFile(new URL("../ops/retention-preview-role.sql", import.meta.url), "utf8");
  await db.query(roleSql.replaceAll("omnidesk_retention_preview", previewRole));
  previewRoleCreated = true;
  await assert.rejects(previewMaintenance(db, orgA), /restricted retention credentials/);
  await db.query(`SET ROLE "${previewRole}"`);
  try {
    const a = await previewMaintenance(db, orgA);
    const b = await previewMaintenance(db, orgB);
    assert.equal(a.candidateCount, 15);
    assert.equal(a.blockedCount, 2);
    assert.equal(b.candidateCount, 5);
    assert.equal(b.blockedCount, 0);
    assert(!JSON.stringify(a).includes(orgA), "Maintenance preview exposed tenant identifier");
    await assert.rejects(previewMaintenance(db, randomUUID()), /not found/);
    for (const sql of [
      "SELECT customer_name FROM app.appointments", "SELECT customer_contact FROM app.appointments",
      "SELECT token_hash FROM app.public_booking_links", "SELECT * FROM app.booking_monthly_pending",
      "DELETE FROM app.appointments WHERE false", "UPDATE app.outbox_events SET status = status WHERE false",
      "SELECT email FROM public.user",
    ]) await assert.rejects(db.query(sql), { code: "42501" });
  } finally { await db.query("RESET ROLE"); }
  const commandPreview = spawnSync(process.execPath, [fileURLToPath(new URL("maintenance-preview.mjs", import.meta.url))], {
    env: { ...process.env, RETENTION_DATABASE_URL: isolatedAdminUrl.toString(), RETENTION_ORGANIZATION_ID: orgA,
      PGOPTIONS: `-c role=${previewRole}` }, encoding: "utf8",
  });
  assert.equal(commandPreview.status, 0, commandPreview.stderr);
  assert.equal(JSON.parse(commandPreview.stdout).candidateCount, 15);
  assert.deepEqual(await snapshot(), original, "Maintenance preview changed data");
  const invalidExecute = spawnSync(process.execPath, [fileURLToPath(new URL("maintenance-preview.mjs", import.meta.url)), "--execute"], {
    env: { ...process.env, RETENTION_DATABASE_URL: "secret-preview-sentinel", RETENTION_ORGANIZATION_ID: orgA }, encoding: "utf8",
  });
  assert.equal(invalidExecute.status, 78);
  assert(!`${invalidExecute.stdout}${invalidExecute.stderr}`.includes("secret-preview-sentinel"));
  for (const [name, options] of [
    [maintenanceOwner, "NOLOGIN"],
    [maintenanceGroup, "NOLOGIN"],
    [maintenanceLogin, `LOGIN PASSWORD '${maintenancePassword}'`],
  ]) {
    await admin.query(`CREATE ROLE "${name}" ${options}`);
    maintenanceRoles.push(name);
  }
  await admin.query(`GRANT "${maintenanceGroup}" TO "${maintenanceLogin}"`);
  await installMaintenance(db);
  operator = new pg.Client({ connectionString: maintenanceUrl(databaseName) });
  await operator.connect();
  await assert.rejects(applyRetention(operator, orgA, 13), { code: "42501" });
  await authorizeMaintenance(db, orgA);
  await assert.rejects(applyRetention(operator, orgB, 5), { code: "42501" });
  await assert.rejects(applyRetention(operator, orgA, 12), { code: "22023" });
  for (const sql of [
    "SELECT customer_contact FROM app.appointments",
    "DELETE FROM app.appointments WHERE false",
    "SELECT * FROM retention.authorized_login",
    "DELETE FROM retention.authorized_login WHERE false",
  ]) await assert.rejects(operator.query(sql), { code: "42501" });
  const runtime = new pg.Client({ connectionString: isolatedRuntimeUrl.toString() });
  await runtime.connect();
  try {
    await assert.rejects(applyRetention(runtime, orgA, 13), { code: "42501" });
  } finally { await runtime.end(); }
  assert.deepEqual(await snapshot(), original, "Denied calls changed data");

  // Raise after source deletion, when the maintenance function inserts the first aggregate.
  await db.query(`CREATE FUNCTION retention.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic interruption'; END; $$;
    CREATE TRIGGER test_fail BEFORE INSERT ON app.booking_monthly_pending
    FOR EACH ROW EXECUTE FUNCTION retention.test_fail()`);
  await assert.rejects(applyRetention(operator, orgA, 13), /synthetic interruption/);
  assert.deepEqual(await snapshot(), original, "Interrupted retention did not roll back every table");
  await db.query("DROP TRIGGER test_fail ON app.booking_monthly_pending; DROP FUNCTION retention.test_fail()");

  function runApply(confirmedTenant) {
    return spawnSync(process.execPath, [fileURLToPath(new URL("maintenance-apply.mjs", import.meta.url)),
      "--execute", confirmedTenant, "13"], {
      env: { ...process.env, RETENTION_EXECUTE_DATABASE_URL: maintenanceUrl(databaseName), RETENTION_ORGANIZATION_ID: orgA },
      encoding: "utf8",
    });
  }
  assert.equal(runApply(orgB).status, 78);
  const applied = runApply(orgA);
  assert.equal(applied.status, 0, applied.stderr);
  const first = JSON.parse(applied.stdout);
  assert.equal(first.removedCount, 13);
  assert.equal(first.blockedCount, 2);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_monthly_history WHERE organization_id = $1", [orgA])).rows[0].count, 0,
    "Partially processed month was published");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.appointments WHERE organization_id = $1", [orgB])).rows[0].count, 5);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.public_booking_links WHERE id = $1", [link])).rows[0].count, 1,
    "Shared public link was removed");
  await db.query("UPDATE app.outbox_events SET status = 'succeeded' WHERE organization_id = $1 AND id = ANY($2::uuid[])", [orgA, [pending, waiting]]);
  const second = new pg.Client({ connectionString: maintenanceUrl(databaseName) });
  await second.connect();
  try {
    const results = await Promise.allSettled([applyRetention(operator, orgA, 2), applyRetention(second, orgA, 2)]);
    const succeeded = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.deepEqual(succeeded.map((result) => result.value.removedCount), [2]);
    assert.deepEqual(rejected.map((result) => result.reason.code), ["22023"]);
  } finally { await second.end(); }
  const history = (await db.query("SELECT to_char(month, 'YYYY-MM') AS month, status, booking_count FROM app.booking_monthly_history WHERE organization_id = $1", [orgA])).rows;
  assert.deepEqual(history, [{ month: eligible.toISOString().slice(0, 7), status: "confirmed", booking_count: 6 }]);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_monthly_pending WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_idempotency WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.outbox_events WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  const finalSnapshot = await snapshot();
  assert.deepEqual(await applyRetention(operator, orgA, 0), { removedCount: 0, blockedCount: 0 });
  assert.deepEqual(await snapshot(), finalSnapshot, "Repeated run changed retained data");
  for (const table of Object.keys(original)) {
    const tenantRows = (rows) => rows.filter(({ row }) => row.organization_id === orgB);
    assert.deepEqual(tenantRows(finalSnapshot[table]), tenantRows(original[table]), `Other tenant changed in ${table}`);
  }
  await admin.query(`CREATE DATABASE "${restoredName}"`);
  postgresTool("pg_restore", restoredName, archive);
  const restoredUrl = new URL(adminUrl);
  restoredUrl.pathname = `/${restoredName}`;
  const restored = new pg.Client({ connectionString: restoredUrl.toString() });
  const restoredOperator = new pg.Client({ connectionString: maintenanceUrl(restoredName) });
  await restored.connect();
  try {
    await installMaintenance(restored);
    await authorizeMaintenance(restored, orgA);
    await restoredOperator.connect();
    assert.deepEqual(await snapshot(restored), original, "Restore did not reproduce the pre-cleanup state");
    await applyRetention(restoredOperator, orgA, 13);
    await restored.query("UPDATE app.outbox_events SET status = 'succeeded' WHERE organization_id = $1 AND id = ANY($2::uuid[])", [orgA, [pending, waiting]]);
    await applyRetention(restoredOperator, orgA, 2);
    assert.deepEqual(await snapshot(restored), finalSnapshot, "Restored database was not reconciled before reuse");
  } finally { await restoredOperator.end(); await restored.end(); }
  console.log("Retention maintenance passed: tenant authorization, restricted login, reviewed counts, rollback, concurrency and backup reconciliation");
} finally {
  if (operator) await operator.end().catch(() => undefined);
  if (dbConnected) await db.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${restoredName}" WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    for (const role of maintenanceRoles.reverse()) await admin.query(`DROP ROLE "${role}"`);
    if (previewRoleCreated) await admin.query(`DROP ROLE "${previewRole}"`);
    await admin.end().catch(() => undefined);
  }
}
