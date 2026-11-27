import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { isQuarterHour, parseInstant, withinWeeklyHours } from "./time";

type Row = { id: string; service_id: string; staff_id: string; starts_at: Date; ends_at: Date; status: string; version: number };

export function parseAppointmentChange(id: string, body: Record<string, unknown>) {
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_appointment", "Invalid appointment selector");
  const expectedVersion = body.expectedVersion;
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 1) throw new ApiError(422, "invalid_version", "Expected a positive appointment version");
  if (body.action === "cancel" && Object.keys(body).every((key) => ["action", "expectedVersion"].includes(key))) {
    return { id, action: "cancel" as const, expectedVersion: Number(expectedVersion) };
  }
  if (body.action === "reschedule" && Object.keys(body).every((key) => ["action", "expectedVersion", "startsAt"].includes(key))) {
    const startsAt = parseInstant(body.startsAt, "startsAt");
    if (!isQuarterHour(startsAt)) throw new ApiError(422, "invalid_booking", "Start time must align to 15 minutes");
    return { id, action: "reschedule" as const, startsAt, expectedVersion: Number(expectedVersion) };
  }
  throw new ApiError(422, "invalid_appointment_change", "Expected cancel or reschedule action");
}

export async function changeAppointment(actor: ActorContext, input: ReturnType<typeof parseAppointmentChange>) {
  requireRole(actor, ["owner", "admin"]);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const member = await client.query<{ role: string }>(
      "SELECT role FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL FOR SHARE",
      [actor.organizationId, actor.userId],
    );
    if (!member.rows[0] || !["owner", "admin"].includes(member.rows[0].role)) throw new ApiError(403, "forbidden", "Insufficient permissions");
    const original = await client.query<Row>(
      "SELECT id, service_id, staff_id, starts_at, ends_at, status, version FROM app.appointments WHERE organization_id = $1 AND id = $2",
      [actor.organizationId, input.id],
    );
    if (!original.rows[0]) throw new ApiError(404, "appointment_not_found", "Appointment not found");
    await client.query("SELECT id FROM app.staff WHERE organization_id = $1 AND id = $2 FOR UPDATE", [actor.organizationId, original.rows[0].staff_id]);
    const locked = await client.query<Row>(
      "SELECT id, service_id, staff_id, starts_at, ends_at, status, version FROM app.appointments WHERE organization_id = $1 AND id = $2 FOR UPDATE",
      [actor.organizationId, input.id],
    );
    const appointment = locked.rows[0];
    if (input.action === "cancel" && appointment.status === "cancelled") {
      await client.query("COMMIT");
      return { id: appointment.id, status: "cancelled", version: appointment.version, replayed: true };
    }
    if (appointment.status !== "confirmed") throw new ApiError(409, "appointment_not_confirmed", "Appointment is not confirmed");
    if (appointment.version !== input.expectedVersion) throw new ApiError(409, "appointment_version_conflict", "Appointment changed; refresh before trying again");
    if (appointment.starts_at.getTime() <= Date.now()) throw new ApiError(409, "appointment_started", "Past or started appointments cannot be changed");
    if (input.action === "cancel") {
      const result = await client.query<{ version: number }>(
        `UPDATE app.appointments SET status = 'cancelled', version = version + 1, cancelled_at = CURRENT_TIMESTAMP,
           cancelled_by_user_id = $3, updated_at = CURRENT_TIMESTAMP WHERE organization_id = $1 AND id = $2 RETURNING version`,
        [actor.organizationId, input.id, actor.userId],
      );
      await client.query(
        "INSERT INTO app.outbox_events (organization_id, appointment_id, event_type, appointment_version) VALUES ($1, $2, 'appointment.cancelled', $3)",
        [actor.organizationId, input.id, result.rows[0].version],
      );
      await client.query("COMMIT");
      return { id: input.id, status: "cancelled", version: result.rows[0].version, replayed: false };
    }
    if (input.startsAt.getTime() < Date.now() || input.startsAt.getTime() > Date.now() + 90 * 86_400_000) {
      throw new ApiError(422, "invalid_booking", "Start time must be within the next 90 days");
    }
    const resource = await client.query<{ time_zone: string; duration_minutes: number }>(
      `SELECT o.time_zone, s.duration_minutes FROM app.services s
         JOIN app.organizations o ON o.id = s.organization_id
         JOIN app.staff t ON t.organization_id = s.organization_id AND t.id = $2 AND t.active
         JOIN app.staff_services ss ON ss.organization_id = s.organization_id AND ss.staff_id = t.id AND ss.service_id = s.id
        WHERE s.organization_id = $1 AND s.id = $3 AND s.active`,
      [actor.organizationId, appointment.staff_id, appointment.service_id],
    );
    if (!resource.rows[0]) throw new ApiError(409, "slot_unavailable", "Service or staff is unavailable");
    const end = new Date(input.startsAt.getTime() + resource.rows[0].duration_minutes * 60_000);
    const hours = await client.query<{ weekday: number; start_minute: number; end_minute: number }>(
      "SELECT weekday, start_minute, end_minute FROM app.weekly_hours WHERE organization_id = $1 AND staff_id = $2",
      [actor.organizationId, appointment.staff_id],
    );
    if (!withinWeeklyHours(input.startsAt, end, resource.rows[0].time_zone, hours.rows.map((row) => ({ weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute })))) {
      throw new ApiError(409, "slot_unavailable", "Time is outside staff working hours");
    }
    const closed = await client.query(
      "SELECT 1 FROM app.staff_closures WHERE organization_id = $1 AND staff_id = $2 AND starts_at < $4 AND ends_at > $3 LIMIT 1",
      [actor.organizationId, appointment.staff_id, input.startsAt, end],
    );
    if (closed.rows[0]) throw new ApiError(409, "slot_unavailable", "Staff is unavailable at this time");
    const result = await client.query<{ version: number }>(
      `UPDATE app.appointments SET starts_at = $3, ends_at = $4, version = version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE organization_id = $1 AND id = $2 RETURNING version`,
      [actor.organizationId, input.id, input.startsAt, end],
    );
    await client.query(
      "INSERT INTO app.outbox_events (organization_id, appointment_id, event_type, appointment_version) VALUES ($1, $2, 'appointment.rescheduled', $3)",
      [actor.organizationId, input.id, result.rows[0].version],
    );
    await client.query("COMMIT");
    return { id: input.id, status: "confirmed", startsAt: input.startsAt.toISOString(), endsAt: end.toISOString(), version: result.rows[0].version, replayed: false };
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23P01") {
      throw new ApiError(409, "slot_unavailable", "Slot was taken by another booking");
    }
    throw error;
  } finally {
    client.release();
  }
}
