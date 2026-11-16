import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");

const databaseName = `omnidesk_monthly_preview_${randomBytes(6).toString("hex")}`;
const isolatedAdminUrl = new URL(adminUrl);
const isolatedRuntimeUrl = new URL(runtimeUrl);
isolatedAdminUrl.pathname = `/${databaseName}`;
isolatedRuntimeUrl.pathname = `/${databaseName}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const previewCli = fileURLToPath(new URL("retention-monthly-preview.mjs", import.meta.url));
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
let adminConnected = false;
let dbConnected = false;

function preview(organizationId) {
  const run = spawnSync(process.execPath, [previewCli], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), RETENTION_ORGANIZATION_ID: organizationId },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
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
  const eligibleA = await appointments(orgA, userId, catalogA, eligible, 5);
  await appointments(orgA, userId, catalogA, eligible, 4, "cancelled");
  await appointments(orgA, userId, catalogA, expired, 5);
  await appointments(orgA, userId, catalogA, recent, 5);
  await appointments(orgB, userId, catalogB, eligible, 5);
  await db.query(
    "UPDATE app.appointments SET customer_name = NULL, customer_contact = NULL, customer_anonymized_at = CURRENT_TIMESTAMP WHERE organization_id = $1 AND id = $2",
    [orgA, eligibleA[0]],
  );
  const before = (await db.query("SELECT count(*)::integer AS count FROM app.appointments")).rows[0].count;

  const monthA = eligible.toISOString().slice(0, 7);
  const monthB = new Date(Date.UTC(eligible.getUTCFullYear(), eligible.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const resultA = preview(orgA);
  assert.equal(resultA.retentionMonths, 12);
  assert.equal(resultA.minimumGroupSize, 5);
  assert.deepEqual(resultA.groups, [{ month: monthA, status: "confirmed", count: 5 }],
    "Rome preview must omit small, recent and expired groups while counting a row without contact");
  const resultB = preview(orgB);
  assert.deepEqual(resultB.groups, [{ month: monthB, status: "confirmed", count: 5 }],
    "Los Angeles preview must use its own local month and must not include the other tenant");
  assert.deepEqual(preview(randomUUID()).groups, [], "Unknown tenant exposed monthly counts");

  const invalid = spawnSync(process.execPath, [previewCli], {
    cwd: root, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), RETENTION_ORGANIZATION_ID: "not-a-uuid" }, encoding: "utf8",
  });
  assert.equal(invalid.status, 64);
  assert.match(invalid.stderr, /RETENTION_ORGANIZATION_ID/);
  const after = (await db.query("SELECT count(*)::integer AS count FROM app.appointments")).rows[0].count;
  assert.equal(after, before, "Preview changed appointments");
  assert.equal((await db.query("SELECT count(*)::integer AS count FROM app.outbox_events")).rows[0].count, 0,
    "Preview changed outbox events");
  console.log("Monthly booking preview passed: tenant isolation, local month, threshold, expiry and read-only behavior");
} finally {
  if (dbConnected) await db.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}
