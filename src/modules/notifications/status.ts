import type { ActorContext } from "@/modules/identity/actor";
import { requireRole } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";

export async function listDeliveryStatus(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<{ id: string; event_type: string; status: string; attempt_count: number; last_error_code: string | null; created_at: Date }>(
    `SELECT e.id, e.event_type, e.status, e.attempt_count, e.last_error_code, e.created_at
       FROM app.outbox_events e
       JOIN app.memberships m ON m.organization_id = e.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE e.organization_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT 50`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map((row) => ({ id: row.id, eventType: row.event_type, status: row.status,
    attemptCount: row.attempt_count, lastErrorCode: row.last_error_code, createdAt: row.created_at.toISOString() }));
}
