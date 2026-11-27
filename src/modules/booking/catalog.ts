import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { withinWeeklyHours } from "./time";

type ServiceRow = { id: string; name: string; duration_minutes: number; price_cents: number; active: boolean };
type StaffRow = { id: string; display_name: string; active: boolean };
type AssignmentRow = { staff_id: string; service_id: string };
type HourRow = { id: string; staff_id: string; weekday: number; start_minute: number; end_minute: number };

function validId(id: string): void {
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_resource", "Invalid resource selector");
}

function dbCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

export function parseService(input: Record<string, unknown>) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const durationMinutes = input.durationMinutes;
  const priceCents = input.priceCents;
  if (!name || name.length > 120 || !Number.isInteger(durationMinutes) || (durationMinutes as number) < 5 || (durationMinutes as number) > 480 || (durationMinutes as number) % 5 !== 0 || !Number.isInteger(priceCents) || (priceCents as number) < 0 || (priceCents as number) > 100000000) {
    throw new ApiError(422, "invalid_service", "Invalid name, duration or price");
  }
  return { name, durationMinutes: durationMinutes as number, priceCents: priceCents as number };
}

export function parseStaff(input: Record<string, unknown>) {
  const displayName = typeof input.displayName === "string" ? input.displayName.trim() : "";
  if (!displayName || displayName.length > 120) throw new ApiError(422, "invalid_staff", "Invalid staff name");
  return { displayName };
}

export function parseHour(input: Record<string, unknown>) {
  const { weekday, startMinute, endMinute } = input;
  if (!Number.isInteger(weekday) || (weekday as number) < 0 || (weekday as number) > 6 || !Number.isInteger(startMinute) || !Number.isInteger(endMinute) || (startMinute as number) < 0 || (endMinute as number) > 1440 || (startMinute as number) >= (endMinute as number)) {
    throw new ApiError(422, "invalid_hours", "Invalid weekday or time range");
  }
  return { weekday: weekday as number, startMinute: startMinute as number, endMinute: endMinute as number };
}

export async function listCatalog(actor: ActorContext) {
  const params = [actor.organizationId, actor.userId];
  const access = `EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL)`;
  const [services, staff, assignments, hours] = await Promise.all([
    getPool().query<ServiceRow>(`SELECT id, name, duration_minutes, price_cents, active FROM app.services WHERE organization_id = $1 AND ${access} ORDER BY name, id`, params),
    getPool().query<StaffRow>(`SELECT id, display_name, active FROM app.staff WHERE organization_id = $1 AND ${access} ORDER BY display_name, id`, params),
    getPool().query<AssignmentRow>(`SELECT staff_id, service_id FROM app.staff_services WHERE organization_id = $1 AND ${access} ORDER BY staff_id, service_id`, params),
    getPool().query<HourRow>(`SELECT id, staff_id, weekday, start_minute, end_minute FROM app.weekly_hours WHERE organization_id = $1 AND ${access} ORDER BY staff_id, weekday, start_minute`, params),
  ]);
  return {
    services: services.rows.map((row) => ({ id: row.id, name: row.name, durationMinutes: row.duration_minutes, priceCents: row.price_cents, active: row.active })),
    staff: staff.rows.map((row) => ({ id: row.id, displayName: row.display_name, active: row.active })),
    assignments: assignments.rows.map((row) => ({ staffId: row.staff_id, serviceId: row.service_id })),
    hours: hours.rows.map((row) => ({ id: row.id, staffId: row.staff_id, weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute })),
  };
}

export async function listActiveServices(actor: ActorContext) {
  const result = await getPool().query<ServiceRow>(
    `SELECT id, name, duration_minutes, price_cents, active FROM app.services v
      WHERE v.organization_id = $1 AND v.active
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = v.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL)
      ORDER BY v.name, v.id LIMIT 13`,
    [actor.organizationId, actor.userId],
  );
  return {
    services: result.rows.slice(0, 12).map((row) => ({ id: row.id, name: row.name,
      durationMinutes: row.duration_minutes, priceCents: row.price_cents })),
    truncated: result.rows.length > 12,
  };
}

export async function findActiveServiceByName(actor: ActorContext, name: string) {
  const result = await getPool().query<Pick<ServiceRow, "id" | "name">>(
    `SELECT v.id, v.name FROM app.services v
      WHERE v.organization_id = $1 AND v.active AND lower(v.name) = lower($3)
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = v.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL)
      ORDER BY v.id LIMIT 2`,
    [actor.organizationId, actor.userId, name],
  );
  return result.rows.length === 1 ? result.rows[0] : null;
}

export async function createService(actor: ActorContext, input: ReturnType<typeof parseService>) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<ServiceRow>(
    `INSERT INTO app.services (organization_id, name, duration_minutes, price_cents, created_by_user_id)
     SELECT $1, $3, $4, $5, m.user_id FROM app.memberships m
      WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
     RETURNING id, name, duration_minutes, price_cents, active`,
    [actor.organizationId, actor.userId, input.name, input.durationMinutes, input.priceCents],
  );
  if (!result.rows[0]) throw new ApiError(403, "forbidden", "Insufficient permissions");
  const row = result.rows[0];
  return { id: row.id, name: row.name, durationMinutes: row.duration_minutes, priceCents: row.price_cents, active: row.active };
}

export async function createStaff(actor: ActorContext, input: ReturnType<typeof parseStaff>) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<StaffRow>(
    `INSERT INTO app.staff (organization_id, display_name, created_by_user_id)
     SELECT $1, $3, m.user_id FROM app.memberships m
      WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
     RETURNING id, display_name, active`,
    [actor.organizationId, actor.userId, input.displayName],
  );
  if (!result.rows[0]) throw new ApiError(403, "forbidden", "Insufficient permissions");
  const row = result.rows[0];
  return { id: row.id, displayName: row.display_name, active: row.active };
}

export async function assignService(actor: ActorContext, staffId: string, serviceId: string) {
  requireRole(actor, ["owner", "admin"]);
  validId(staffId);
  validId(serviceId);
  const result = await getPool().query<AssignmentRow>(
    `INSERT INTO app.staff_services (organization_id, staff_id, service_id)
     SELECT $1, s.id, v.id FROM app.staff s
       JOIN app.services v ON v.organization_id = s.organization_id AND v.id = $4 AND v.active
       JOIN app.memberships m ON m.organization_id = s.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE s.organization_id = $1 AND s.id = $3 AND s.active
     ON CONFLICT DO NOTHING RETURNING staff_id, service_id`,
    [actor.organizationId, actor.userId, staffId, serviceId],
  );
  if (!result.rows[0]) throw new ApiError(404, "assignment_unavailable", "Staff or service not found, or already assigned");
  return { staffId: result.rows[0].staff_id, serviceId: result.rows[0].service_id };
}

export async function addWeeklyHours(actor: ActorContext, staffId: string, input: ReturnType<typeof parseHour>) {
  requireRole(actor, ["owner", "admin"]);
  validId(staffId);
  try {
    const result = await getPool().query<HourRow>(
      `INSERT INTO app.weekly_hours (organization_id, staff_id, weekday, start_minute, end_minute)
       SELECT $1, s.id, $4, $5, $6 FROM app.staff s
         JOIN app.memberships m ON m.organization_id = s.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        WHERE s.organization_id = $1 AND s.id = $3 AND s.active
       RETURNING id, staff_id, weekday, start_minute, end_minute`,
      [actor.organizationId, actor.userId, staffId, input.weekday, input.startMinute, input.endMinute],
    );
    if (!result.rows[0]) throw new ApiError(404, "staff_not_found", "Staff member not found");
    const row = result.rows[0];
    return { id: row.id, staffId: row.staff_id, weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute };
  } catch (error) {
    if (dbCode(error) === "23P01") throw new ApiError(409, "hours_overlap", "Weekly hours overlap another interval");
    throw error;
  }
}

export async function removeWeeklyHours(actor: ActorContext, staffId: string, hourId: string) {
  requireRole(actor, ["owner", "admin"]);
  validId(staffId);
  validId(hourId);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const staff = await client.query<{ time_zone: string }>(
      `SELECT o.time_zone FROM app.staff s
         JOIN app.organizations o ON o.id = s.organization_id
         JOIN app.memberships m ON m.organization_id = s.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        WHERE s.organization_id = $1 AND s.id = $3 FOR UPDATE OF s`,
      [actor.organizationId, actor.userId, staffId],
    );
    if (!staff.rows[0]) throw new ApiError(404, "staff_not_found", "Staff member not found");
    const hours = await client.query<{ id: string; weekday: number; start_minute: number; end_minute: number }>(
      "SELECT id, weekday, start_minute, end_minute FROM app.weekly_hours WHERE organization_id = $1 AND staff_id = $2",
      [actor.organizationId, staffId],
    );
    if (!hours.rows.some((row) => row.id === hourId)) throw new ApiError(404, "hours_not_found", "Weekly hours not found");
    const remaining = hours.rows.filter((row) => row.id !== hourId).map((row) => ({ weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute }));
    const appointments = await client.query<{ starts_at: Date; ends_at: Date }>(
      `SELECT starts_at, ends_at FROM app.appointments WHERE organization_id = $1 AND staff_id = $2
        AND status = 'confirmed' AND starts_at >= CURRENT_TIMESTAMP`,
      [actor.organizationId, staffId],
    );
    if (appointments.rows.some((row) => !withinWeeklyHours(row.starts_at, row.ends_at, staff.rows[0].time_zone, remaining))) {
      throw new ApiError(409, "hours_in_use", "Confirmed appointments require these hours");
    }
    await client.query("DELETE FROM app.weekly_hours WHERE organization_id = $1 AND staff_id = $2 AND id = $3", [actor.organizationId, staffId, hourId]);
    await client.query("COMMIT");
    return { id: hourId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
