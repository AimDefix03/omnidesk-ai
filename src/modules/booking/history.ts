import type { ActorContext } from "@/modules/identity/actor";
import { requireRole } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";

type MonthlyRow = { month: string; status: "confirmed" | "cancelled"; booking_count: number };

export async function listMonthlyHistory(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<MonthlyRow>(
    `SELECT to_char(h.month, 'YYYY-MM') AS month, h.status, h.booking_count
       FROM app.booking_monthly_history h
       JOIN app.organizations o ON o.id = h.organization_id
       JOIN app.memberships m ON m.organization_id = h.organization_id
      WHERE h.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        AND 'booking' = ANY(o.enabled_modules)
        AND h.booking_count >= 5
        AND ((h.month + INTERVAL '1 month') AT TIME ZONE o.time_zone) <= CURRENT_TIMESTAMP - INTERVAL '2160 hours'
        AND ((h.month + INTERVAL '13 months') AT TIME ZONE o.time_zone) > CURRENT_TIMESTAMP
      ORDER BY h.month DESC, h.status`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map((row) => ({ month: row.month, status: row.status, count: row.booking_count }));
}
