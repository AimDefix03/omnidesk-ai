import type { ActorContext } from "@/modules/identity/actor";
import { uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { localDateTime, rangesOverlap, withinWeeklyHours, type WeeklyInterval } from "./time";

type StaffRow = { id: string; display_name: string; duration_minutes: number };
type HourRow = { staff_id: string; weekday: number; start_minute: number; end_minute: number };
type BlockRow = { staff_id: string; starts_at: Date; ends_at: Date };

export function parseAvailabilityQuery(url: URL) {
  if ([...url.searchParams.keys()].some((key) => !["serviceId", "day"].includes(key)) ||
    ["serviceId", "day"].some((key) => url.searchParams.getAll(key).length !== 1)) {
    throw new ApiError(422, "invalid_availability", "Expected serviceId and day once each");
  }
  const serviceId = url.searchParams.get("serviceId") ?? "";
  if (!uuidPattern.test(serviceId)) throw new ApiError(422, "invalid_availability", "Invalid service selector");
  const day = url.searchParams.get("day") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ApiError(422, "invalid_availability", "Invalid local day");
  const [year, month, date] = day.split("-").map(Number);
  const dayEpoch = Date.UTC(year, month - 1, date);
  if (new Date(dayEpoch).toISOString().slice(0, 10) !== day || dayEpoch < Date.now() - 2 * 86_400_000 || dayEpoch > Date.now() + 90 * 86_400_000) {
    throw new ApiError(422, "invalid_availability", "Day must be within the next 90 days");
  }
  // Every IANA local day falls within this UTC window, including DST changes.
  return { serviceId, day, year, month, date, from: new Date(dayEpoch - 14 * 3_600_000), to: new Date(dayEpoch + 36 * 3_600_000) };
}

export async function findAvailableSlots(actor: ActorContext, input: ReturnType<typeof parseAvailabilityQuery>) {
  const params = [actor.organizationId, actor.userId, input.serviceId];
  const staff = await getPool().query<StaffRow>(
    `SELECT s.id, s.display_name, v.duration_minutes FROM app.staff_services ss
       JOIN app.staff s ON s.organization_id = ss.organization_id AND s.id = ss.staff_id AND s.active
       JOIN app.services v ON v.organization_id = ss.organization_id AND v.id = ss.service_id AND v.active
       JOIN app.memberships m ON m.organization_id = ss.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL
      WHERE ss.organization_id = $1 AND ss.service_id = $3
      ORDER BY s.display_name, s.id`,
    params,
  );
  if (!staff.rows.length) return { timeZone: actor.organization.timeZone, slots: [], truncated: false };
  const staffIds = staff.rows.map((row) => row.id);
  const scoped = `organization_id = $1 AND staff_id = ANY($3::uuid[]) AND EXISTS
    (SELECT 1 FROM app.memberships m WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL)`;
  const [hours, closures, appointments] = await Promise.all([
    getPool().query<HourRow>(`SELECT staff_id, weekday, start_minute, end_minute FROM app.weekly_hours WHERE ${scoped}`, [actor.organizationId, actor.userId, staffIds]),
    getPool().query<BlockRow>(`SELECT staff_id, starts_at, ends_at FROM app.staff_closures WHERE ${scoped} AND starts_at < $5 AND ends_at > $4`, [actor.organizationId, actor.userId, staffIds, input.from, input.to]),
    getPool().query<BlockRow>(`SELECT staff_id, starts_at, ends_at FROM app.appointments WHERE ${scoped} AND status = 'confirmed' AND starts_at < $5 AND ends_at > $4`, [actor.organizationId, actor.userId, staffIds, input.from, input.to]),
  ]);
  const intervalsByStaff = new Map<string, WeeklyInterval[]>();
  for (const row of hours.rows) {
    const intervals = intervalsByStaff.get(row.staff_id) ?? [];
    intervals.push({ weekday: row.weekday, startMinute: row.start_minute, endMinute: row.end_minute });
    intervalsByStaff.set(row.staff_id, intervals);
  }
  const blocksByStaff = new Map<string, BlockRow[]>();
  for (const row of [...closures.rows, ...appointments.rows]) {
    const blocks = blocksByStaff.get(row.staff_id) ?? [];
    blocks.push(row);
    blocksByStaff.set(row.staff_id, blocks);
  }
  const slots: { staffId: string; staffName: string; startsAt: string; endsAt: string }[] = [];
  const first = Math.ceil(Math.max(input.from.getTime(), Date.now()) / 900_000) * 900_000;
  for (const person of staff.rows) {
    const duration = person.duration_minutes * 60_000;
    for (let epoch = first; epoch + duration <= input.to.getTime(); epoch += 900_000) {
      const start = new Date(epoch);
      const end = new Date(epoch + duration);
      const local = localDateTime(start, actor.organization.timeZone);
      if (local.year !== input.year || local.month !== input.month || local.day !== input.date) continue;
      if (!withinWeeklyHours(start, end, actor.organization.timeZone, intervalsByStaff.get(person.id) ?? [])) continue;
      if ((blocksByStaff.get(person.id) ?? []).some((block) => rangesOverlap(start, end, block.starts_at, block.ends_at))) continue;
      slots.push({ staffId: person.id, staffName: person.display_name, startsAt: start.toISOString(), endsAt: end.toISOString() });
    }
  }
  slots.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.staffName.localeCompare(b.staffName));
  return { timeZone: actor.organization.timeZone, slots: slots.slice(0, 300), truncated: slots.length > 300 };
}
