import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { rehearseBookingRetention } from "./lib/booking-retention.mjs";
import { previewMaintenance } from "./lib/maintenance-preview.mjs";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");

const databaseName = `omnidesk_retention_test_${randomBytes(6).toString("hex")}`;
const restoredName = `omnidesk_retention_test_${randomBytes(6).toString("hex")}`;
const previewRole = `omnidesk_preview_test_${randomBytes(6).toString("hex")}`;
let previewRoleCreated = false;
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
  await assert.rejects(rehearseBookingRetention(admin, orgA), /isolated test database/);
  await assert.rejects(rehearseBookingRetention(db, "invalid"), /Invalid retention organization/);
  await assert.rejects(rehearseBookingRetention(db, randomUUID()), /not found/);
  const runtime = new pg.Client({ connectionString: isolatedRuntimeUrl.toString() });
  await runtime.connect();
  try {
    await assert.rejects(rehearseBookingRetention(runtime, orgA), { code: "42501" });
  } finally { await runtime.end(); }
  // Fail after source deletion and staging update: the transaction must restore everything.
  const failingClient = { query: async (...args) => {
    const result = await db.query(...args);
    if (args[0].includes("ON CONFLICT (organization_id, month, status) DO UPDATE")) throw new Error("synthetic interruption");
    return result;
  } };
  await assert.rejects(rehearseBookingRetention(failingClient, orgA), /synthetic interruption/);
  assert.deepEqual(await snapshot(), original, "Interrupted retention did not roll back every table");
  const first = await rehearseBookingRetention(db, orgA);
  assert.equal(first.removedCount, 13);
  assert.equal(first.blockedCount, 2);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_monthly_history WHERE organization_id = $1", [orgA])).rows[0].count, 0,
    "Partially processed month was published");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.appointments WHERE organization_id = $1", [orgB])).rows[0].count, 5);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.public_booking_links WHERE id = $1", [link])).rows[0].count, 1,
    "Shared public link was removed");
  await db.query("UPDATE app.outbox_events SET status = 'succeeded' WHERE organization_id = $1 AND id = ANY($2::uuid[])", [orgA, [pending, waiting]]);
  const second = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
  await second.connect();
  try {
    const results = await Promise.all([rehearseBookingRetention(db, orgA), rehearseBookingRetention(second, orgA)]);
    assert.equal(results.reduce((sum, item) => sum + item.removedCount, 0), 2, "Concurrent runs counted a booking twice");
  } finally { await second.end(); }
  const history = (await db.query("SELECT to_char(month, 'YYYY-MM') AS month, status, booking_count FROM app.booking_monthly_history WHERE organization_id = $1", [orgA])).rows;
  assert.deepEqual(history, [{ month: eligible.toISOString().slice(0, 7), status: "confirmed", booking_count: 6 }]);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_monthly_pending WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.booking_idempotency WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM app.outbox_events WHERE organization_id = $1", [orgA])).rows[0].count, 0);
  const finalSnapshot = await snapshot();
  assert.deepEqual(await rehearseBookingRetention(db, orgA), { removedCount: 0, blockedCount: 0 });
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
  await restored.connect();
  try {
    assert.deepEqual(await snapshot(restored), original, "Restore did not reproduce the pre-cleanup state");
    await rehearseBookingRetention(restored, orgA);
    await restored.query("UPDATE app.outbox_events SET status = 'succeeded' WHERE organization_id = $1 AND id = ANY($2::uuid[])", [orgA, [pending, waiting]]);
    await rehearseBookingRetention(restored, orgA);
    assert.deepEqual(await snapshot(restored), finalSnapshot, "Restored database was not reconciled before reuse");
  } finally { await restored.end(); }
  console.log("Retention rehearsal passed: rollback, concurrency, blocked events, monthly threshold, tenant isolation and pre-cleanup backup reconciliation");
} finally {
  if (dbConnected) await db.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${restoredName}" WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    if (previewRoleCreated) await admin.query(`DROP ROLE "${previewRole}"`);
    await admin.end().catch(() => undefined);
  }
}
