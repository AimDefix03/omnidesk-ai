import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { localWallTimeToInstant } from "./time";

type ClosureRow = { id: string; staff_id: string; starts_at: Date; ends_at: Date; reason: string };

function mapClosure(row: ClosureRow) {
  return { id: row.id, staffId: row.staff_id, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(), reason: row.reason };
}

export function parseClosure(input: Record<string, unknown>, timeZone: string) {
  const staffId = input.staffId;
  const startsAt = localWallTimeToInstant(input.startsLocal, timeZone);
  const endsAt = localWallTimeToInstant(input.endsLocal, timeZone);
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (typeof staffId !== "string" || !uuidPattern.test(staffId) || !reason || reason.length > 160 || endsAt <= startsAt || endsAt.getTime() - startsAt.getTime() > 30 * 86_400_000) {
    throw new ApiError(422, "invalid_closure", "Invalid staff, reason or closure range");
  }
  return { staffId, startsAt, endsAt, reason };
}

export async function addClosure(actor: ActorContext, input: ReturnType<typeof parseClosure>) {
  requireRole(actor, ["owner", "admin"]);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const member = await client.query<{ role: string }>(
      "SELECT role FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL FOR SHARE",
      [actor.organizationId, actor.userId],
    );
    if (!member.rows[0] || !["owner", "admin"].includes(member.rows[0].role)) throw new ApiError(403, "forbidden", "Insufficient permissions");
    const staff = await client.query(
      "SELECT id FROM app.staff WHERE organization_id = $1 AND id = $2 AND active FOR UPDATE",
      [actor.organizationId, input.staffId],
    );
    if (!staff.rows[0]) throw new ApiError(404, "staff_not_found", "Staff member not found");
    const booked = await client.query(
      `SELECT 1 FROM app.appointments WHERE organization_id = $1 AND staff_id = $2 AND status = 'confirmed'
        AND starts_at < $4 AND ends_at > $3 LIMIT 1`,
      [actor.organizationId, input.staffId, input.startsAt, input.endsAt],
    );
    if (booked.rows[0]) throw new ApiError(409, "closure_conflict", "A confirmed appointment overlaps this closure");
    const inserted = await client.query<ClosureRow>(
      `INSERT INTO app.staff_closures (organization_id, staff_id, starts_at, ends_at, reason, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, staff_id, starts_at, ends_at, reason`,
      [actor.organizationId, input.staffId, input.startsAt, input.endsAt, input.reason, actor.userId],
    );
    await client.query("COMMIT");
    return mapClosure(inserted.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listClosures(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<ClosureRow>(
    `SELECT c.id, c.staff_id, c.starts_at, c.ends_at, c.reason FROM app.staff_closures c
       JOIN app.memberships m ON m.organization_id = c.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE c.organization_id = $1 AND c.ends_at > CURRENT_TIMESTAMP
      ORDER BY c.starts_at, c.id LIMIT 200`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map(mapClosure);
}

export async function removeClosure(actor: ActorContext, id: string) {
  requireRole(actor, ["owner", "admin"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_closure", "Invalid closure selector");
  const result = await getPool().query(
    `DELETE FROM app.staff_closures c USING app.memberships m
      WHERE c.organization_id = $1 AND c.id = $3
        AND m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      RETURNING c.id`,
    [actor.organizationId, actor.userId, id],
  );
  if (!result.rows[0]) throw new ApiError(404, "closure_not_found", "Closure not found");
  return { id };
}
