import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");

const name = `omnidesk_retention_preview_${randomBytes(6).toString("hex")}`;
const isolatedAdminUrl = new URL(adminUrl);
const isolatedRuntimeUrl = new URL(runtimeUrl);
isolatedAdminUrl.pathname = `/${name}`;
isolatedRuntimeUrl.pathname = `/${name}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const previewCli = fileURLToPath(new URL("retention-booking-preview.mjs", import.meta.url));
const rollbackCount = (await readdir(new URL("../db/migrations/", import.meta.url)))
  .filter((name) => name.endsWith(".mjs") && name >= "20261115000000_booking_anonymization_fields.mjs").length;
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
let adminConnected = false;
let dbConnected = false;

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function preview(organizationId) {
  const run = spawnSync(process.execPath, [previewCli], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), RETENTION_ORGANIZATION_ID: organizationId },
    encoding: "utf8",
  });
  expect(!run.error && run.status === 0, `Booking retention preview failed: ${run.stderr}`);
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

async function appointment(organizationId, userId, service, staff, status, ageDays, cancelledAgeDays = null) {
  return (await db.query(
    `INSERT INTO app.appointments
       (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact,
        status, created_by_user_id, cancelled_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP - ($6::integer * INTERVAL '1 day') - INTERVAL '1 hour',
       CURRENT_TIMESTAMP - ($6::integer * INTERVAL '1 day'), $7, 'cliente@example.invalid', $4, $5,
       CASE WHEN $8::integer IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - ($8 * INTERVAL '1 day') END)
     RETURNING id`,
    [organizationId, service, staff, status, userId, ageDays, `Cliente ${randomBytes(3).toString("hex")}`, cancelledAgeDays],
  )).rows[0].id;
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${name}"`);
  await db.connect();
  dbConnected = true;
  const migrated = spawnSync(process.execPath,
    [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"],
    { cwd: root, env: { ...process.env, DATABASE_URL: isolatedAdminUrl.toString() }, stdio: "ignore" });
  expect(!migrated.error && migrated.status === 0, "Isolated migrations failed");

  const userId = (await db.query(
    `INSERT INTO public."user" (name, email, "emailVerified")
     VALUES ('Owner', $1, true) RETURNING id`,
    [`owner-${randomBytes(4).toString("hex")}@example.invalid`],
  )).rows[0].id;
  const orgA = (await db.query("INSERT INTO app.organizations (name, time_zone) VALUES ('A', 'Europe/Rome') RETURNING id")).rows[0].id;
  const orgB = (await db.query("INSERT INTO app.organizations (name, time_zone) VALUES ('B', 'Europe/Rome') RETURNING id")).rows[0].id;
  await db.query("INSERT INTO app.memberships (organization_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'owner')", [orgA, orgB, userId]);
  const a = await catalog(orgA, userId);
  const b = await catalog(orgB, userId);
  const oldA = await appointment(orgA, userId, a.service, a.staff, "confirmed", 100);
  const recentA = await appointment(orgA, userId, a.service, a.staff, "confirmed", 89);
  await appointment(orgA, userId, a.service, a.staff, "cancelled", 110, 100);
  await appointment(orgA, userId, a.service, a.staff, "cancelled", 110, 10);
  const oldB = await appointment(orgB, userId, b.service, b.staff, "confirmed", 100);
  const linkA = (await db.query(`INSERT INTO app.public_booking_links
    (organization_id, token_hash, created_by_user_id, expires_at)
    VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '30 days') RETURNING id`,
  [orgA, randomBytes(32).toString("hex"), userId])).rows[0].id;
  const linkB = (await db.query(`INSERT INTO app.public_booking_links
    (organization_id, token_hash, created_by_user_id, expires_at)
    VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '30 days') RETURNING id`,
  [orgB, randomBytes(32).toString("hex"), userId])).rows[0].id;
  await db.query("UPDATE app.appointments SET public_booking_link_id = $1 WHERE organization_id = $2 AND id IN ($3, $4)",
    [linkA, orgA, oldA, recentA]);
  await db.query("UPDATE app.appointments SET public_booking_link_id = $1 WHERE organization_id = $2 AND id = $3",
    [linkB, orgB, oldB]);
  for (const [organizationId, appointmentId] of [[orgA, oldA], [orgB, oldB]]) {
    await db.query(`INSERT INTO app.booking_idempotency
      (organization_id, actor_user_id, idempotency_key, payload_hash, appointment_id)
      VALUES ($1, $2, $3, $4, $5)`, [organizationId, userId, randomUUID(), randomBytes(32).toString("hex"), appointmentId]);
  }
  await db.query(
    "INSERT INTO app.outbox_events (organization_id, appointment_id, event_type) VALUES ($1, $2, 'appointment.created')",
    [orgA, oldA],
  );
  await db.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, status, attempt_count, locked_at)
    VALUES ($1, $2, 'appointment.rescheduled', 'processing', 1, CURRENT_TIMESTAMP)`, [orgA, oldA]);
  await db.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, status, external_id, processed_at)
    VALUES ($1, $2, 'appointment.created', 'succeeded', 'synthetic-delivery-a', CURRENT_TIMESTAMP),
           ($3, $4, 'appointment.created', 'succeeded', 'synthetic-delivery-b', CURRENT_TIMESTAMP)`,
  [orgA, oldA, orgB, oldB]);

  const resultA = preview(orgA);
  expect(resultA.candidateCount === 2 && resultA.pendingNotificationCount === 1 && resultA.withoutPendingNotificationCount === 1,
    "Preview did not separate old bookings, recent bookings and pending notifications for tenant A");
  expect(resultA.idempotencyRecordCount === 1 && resultA.outboxEventCount === 3 && resultA.externalDeliveryIdCount === 1 &&
    resultA.linkedAppointmentCount === 1 && resultA.publicLinkCount === 1 && resultA.sharedPublicLinkCount === 1,
  "Preview missed tenant A references or a link shared with a recent appointment");
  const resultB = preview(orgB);
  expect(resultB.candidateCount === 1 && resultB.pendingNotificationCount === 0 && resultB.withoutPendingNotificationCount === 1,
    "Preview leaked tenant A counts into tenant B");
  expect(resultB.idempotencyRecordCount === 1 && resultB.outboxEventCount === 1 && resultB.externalDeliveryIdCount === 1 &&
    resultB.linkedAppointmentCount === 1 && resultB.publicLinkCount === 1 && resultB.sharedPublicLinkCount === 0,
  "Preview leaked related records across tenants");
  const absent = preview(randomUUID());
  expect(absent.candidateCount === 0 && absent.pendingNotificationCount === 0 && absent.idempotencyRecordCount === 0 &&
    absent.outboxEventCount === 0 && absent.externalDeliveryIdCount === 0 && absent.linkedAppointmentCount === 0 &&
    absent.publicLinkCount === 0 && absent.sharedPublicLinkCount === 0, "Unknown tenant preview exposed data");
  try {
    await db.query("UPDATE app.appointments SET customer_contact = NULL WHERE organization_id = $1 AND id = $2", [orgA, oldA]);
    throw new Error("Partial customer removal was accepted");
  } catch (error) {
    if (error.code !== "23514") throw error;
  }
  await db.query(
    "UPDATE app.appointments SET customer_name = NULL, customer_contact = NULL, customer_anonymized_at = CURRENT_TIMESTAMP WHERE organization_id = $1 AND id = $2",
    [orgA, oldA],
  );
  const afterAnonymization = preview(orgA);
  expect(afterAnonymization.candidateCount === 1 && afterAnonymization.pendingNotificationCount === 0 &&
    afterAnonymization.idempotencyRecordCount === 0 && afterAnonymization.outboxEventCount === 0 &&
    afterAnonymization.linkedAppointmentCount === 0,
    "Preview counted a synthetic appointment whose customer fields were already removed");
  const invalid = spawnSync(process.execPath, [previewCli], {
    cwd: root, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), RETENTION_ORGANIZATION_ID: "not-a-uuid" }, encoding: "utf8",
  });
  expect(invalid.status === 64 && invalid.stderr.includes("RETENTION_ORGANIZATION_ID"), "Invalid tenant ID was accepted");
  const unchanged = (await db.query("SELECT count(*)::integer AS count FROM app.appointments WHERE customer_contact = 'cliente@example.invalid'")).rows[0].count;
  expect(unchanged === 4, "Read-only preview changed customer records");
  const removed = (await db.query("SELECT customer_name, customer_contact, customer_anonymized_at FROM app.appointments WHERE id = $1", [oldA])).rows[0];
  expect(removed.customer_name === null && removed.customer_contact === null && removed.customer_anonymized_at,
    "Synthetic customer removal did not preserve the paired field invariant");
  const migrationCount = (await db.query("SELECT count(*)::integer AS count FROM public.pgmigrations")).rows[0].count;
  const downWithRemovedCustomer = spawnSync(process.execPath,
    [migrationCli, "down", String(rollbackCount), "-m", "db/migrations", "--migrations-schema", "public"],
    { cwd: root, env: { ...process.env, DATABASE_URL: isolatedAdminUrl.toString() }, stdio: "pipe" });
  expect(downWithRemovedCustomer.status !== 0, "Migration down restored required fields after synthetic anonymization");
  expect((await db.query("SELECT count(*)::integer AS count FROM public.pgmigrations")).rows[0].count === migrationCount,
    "Failed migration down changed the schema history");
  expect((await db.query("SELECT count(*)::integer AS count FROM app.outbox_events WHERE appointment_id = $1", [oldA])).rows[0].count === 3,
    "Read-only preview changed the outbox");
  console.log("Booking retention preview: tenant counts, related records, shared links and read-only behavior passed");
} finally {
  if (dbConnected) await db.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}
