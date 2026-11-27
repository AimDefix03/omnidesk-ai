import { createHash } from "node:crypto";

import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { isQuarterHour, parseInstant, withinWeeklyHours } from "./time";

type AppointmentRow = {
  id: string; service_id: string; staff_id: string; starts_at: Date; ends_at: Date;
  customer_name: string | null; customer_contact: string | null; status: "confirmed" | "cancelled"; version: number;
};

function mapAppointment(row: AppointmentRow) {
  return { id: row.id, serviceId: row.service_id, staffId: row.staff_id, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(), customerName: row.customer_name, customerContact: row.customer_contact, status: row.status, version: row.version };
}

function dbCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

export function parseBooking(input: Record<string, unknown>, key: string | null) {
  const serviceId = input.serviceId;
  const staffId = input.staffId;
  const startsAt = parseInstant(input.startsAt, "startsAt");
  const customer = input.customer;
  const record = customer && typeof customer === "object" && !Array.isArray(customer) ? customer as Record<string, unknown> : null;
  const customerName = typeof record?.name === "string" ? record.name.trim() : "";
  const customerContact = typeof record?.contact === "string" ? record.contact.trim() : "";
  if (!key || !uuidPattern.test(key)) throw new ApiError(422, "invalid_idempotency_key", "A UUID Idempotency-Key is required");
  if (typeof serviceId !== "string" || !uuidPattern.test(serviceId) || typeof staffId !== "string" || !uuidPattern.test(staffId) || input.confirmed !== true ||
    !customerName || customerName.length > 120 || customerContact.length < 3 || customerContact.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(customerName + customerContact) || !record || Object.keys(record).some((field) => !["name", "contact"].includes(field))) {
    throw new ApiError(422, "invalid_booking", "Invalid booking details or explicit confirmation missing");
  }
  if (!isQuarterHour(startsAt)) throw new ApiError(422, "invalid_booking", "Start time must align to 15 minutes");
  return { serviceId, staffId, startsAt, customerName, customerContact, idempotencyKey: key };
}

export async function createAppointment(actor: ActorContext, input: ReturnType<typeof parseBooking>, publicTokenHash?: string) {
  requireRole(actor, ["owner", "admin"]);
  const fingerprint = createHash("sha256").update(JSON.stringify([input.serviceId, input.staffId, input.startsAt.toISOString(), input.customerName, input.customerContact])).digest("hex");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Serialize appointment creation and module configuration on the same row.
    const active = await client.query(
      "SELECT id FROM app.organizations WHERE id = $1 AND 'booking' = ANY(enabled_modules) FOR SHARE",
      [actor.organizationId],
    );
    if (!active.rowCount) {
      if (publicTokenHash) throw new ApiError(404, "booking_link_not_found", "Booking link not found");
      throw new ApiError(403, "workspace_module_disabled", "This workspace module is disabled");
    }
    let publicLinkId: string | null = null;
    const membership = await client.query<{ role: string }>(
      "SELECT role FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL FOR SHARE",
      [actor.organizationId, actor.userId],
    );
    if (!membership.rows[0] || !["owner", "admin"].includes(membership.rows[0].role)) throw new ApiError(403, "forbidden", "Insufficient permissions");
    if (publicTokenHash) {
      const link = await client.query<{ id: string }>(
        `SELECT id FROM app.public_booking_links
          WHERE organization_id = $1 AND created_by_user_id = $2 AND token_hash = $3
            AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP FOR SHARE`,
        [actor.organizationId, actor.userId, publicTokenHash],
      );
      if (!link.rows[0]) throw new ApiError(404, "booking_link_not_found", "Booking link not found");
      publicLinkId = link.rows[0].id;
    }
    await client.query(
      `INSERT INTO app.booking_idempotency (organization_id, actor_user_id, idempotency_key, payload_hash)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [actor.organizationId, actor.userId, input.idempotencyKey, fingerprint],
    );
    const reservation = await client.query<{ payload_hash: string; appointment_id: string | null }>(
      `SELECT payload_hash, appointment_id FROM app.booking_idempotency
        WHERE organization_id = $1 AND actor_user_id = $2 AND idempotency_key = $3 FOR UPDATE`,
      [actor.organizationId, actor.userId, input.idempotencyKey],
    );
    if (reservation.rows[0]?.payload_hash !== fingerprint) throw new ApiError(409, "idempotency_conflict", "Idempotency key was used for another booking");
    if (reservation.rows[0].appointment_id) {
      const existing = await client.query<AppointmentRow>(
        `SELECT id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact, status, version
           FROM app.appointments WHERE organization_id = $1 AND id = $2`,
        [actor.organizationId, reservation.rows[0].appointment_id],
      );
      if (!existing.rows[0]) throw new Error("Idempotent appointment missing");
      await client.query("COMMIT");
      return { appointment: mapAppointment(existing.rows[0]), replayed: true };
    }
    const resource = await client.query<{ time_zone: string; duration_minutes: number }>(
      `SELECT o.time_zone, v.duration_minutes FROM app.staff s
         JOIN app.organizations o ON o.id = s.organization_id
         JOIN app.staff_services ss ON ss.organization_id = s.organization_id AND ss.staff_id = s.id AND ss.service_id = $3
         JOIN app.services v ON v.organization_id = ss.organization_id AND v.id = ss.service_id AND v.active
        WHERE s.organization_id = $1 AND s.id = $2 AND s.active
        FOR UPDATE OF s`,
      [actor.organizationId, input.staffId, input.serviceId],
    );
    if (!resource.rows[0]) throw new ApiError(409, "slot_unavailable", "Staff or service is unavailable");
    const now = Date.now();
    if (input.startsAt.getTime() < now || input.startsAt.getTime() > now + 90 * 86_400_000) throw new ApiError(422, "invalid_booking", "Start time must be within the next 90 days");
    const end = new Date(input.startsAt.getTime() + resource.rows[0].duration_minutes * 60_000);
    const hours = await client.query<{ weekday: number; start_minute: number; end_minute: number }>(
      "SELECT weekday, start_minute, end_minute FROM app.weekly_hours WHERE organization_id = $1 AND staff_id = $2",
      [actor.organizationId, input.staffId],
    );
    if (!withinWeeklyHours(input.startsAt, end, resource.rows[0].time_zone, hours.rows.map((row) => ({ weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute })))) {
      throw new ApiError(409, "slot_unavailable", "Time is outside staff working hours");
    }
    const closed = await client.query(
      `SELECT 1 FROM app.staff_closures WHERE organization_id = $1 AND staff_id = $2
        AND starts_at < $4 AND ends_at > $3 LIMIT 1`,
      [actor.organizationId, input.staffId, input.startsAt, end],
    );
    if (closed.rows[0]) throw new ApiError(409, "slot_unavailable", "Staff is unavailable at this time");
    const result = await client.query<AppointmentRow>(
      `INSERT INTO app.appointments
         (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact, created_by_user_id, public_booking_link_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact, status, version`,
      [actor.organizationId, input.serviceId, input.staffId, input.startsAt, end, input.customerName, input.customerContact, actor.userId, publicLinkId],
    );
    const appointment = result.rows[0];
    await client.query(
      "INSERT INTO app.outbox_events (organization_id, appointment_id, event_type) VALUES ($1, $2, 'appointment.created')",
      [actor.organizationId, appointment.id],
    );
    await client.query(
      `UPDATE app.booking_idempotency SET appointment_id = $4
        WHERE organization_id = $1 AND actor_user_id = $2 AND idempotency_key = $3`,
      [actor.organizationId, actor.userId, input.idempotencyKey, appointment.id],
    );
    await client.query("COMMIT");
    return { appointment: mapAppointment(appointment), replayed: false };
  } catch (error) {
    await client.query("ROLLBACK");
    if (dbCode(error) === "23P01") throw new ApiError(409, "slot_unavailable", "Slot was taken by another booking");
    if (dbCode(error) === "23503") throw new ApiError(409, "slot_unavailable", "Staff or service is unavailable");
    throw error;
  } finally {
    client.release();
  }
}

export async function listUpcomingAppointments(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<AppointmentRow>(
    `SELECT a.id, a.service_id, a.staff_id, a.starts_at, a.ends_at, a.customer_name, a.customer_contact, a.status, a.version
       FROM app.appointments a JOIN app.memberships m ON m.organization_id = a.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE a.organization_id = $1 AND a.starts_at >= CURRENT_TIMESTAMP - INTERVAL '1 day'
      ORDER BY a.starts_at, a.id LIMIT 200`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map(mapAppointment);
}
