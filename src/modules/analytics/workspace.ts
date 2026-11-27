import { listMonthlyHistory } from "@/modules/booking/history";
import { requireRole, type ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

type WorkspaceCounts = {
  booking: boolean;
  inventory: { products: number; variants: number; outOfStock: number } | null;
  knowledge: { published: number; drafts: number } | null;
};

export async function getWorkspaceAnalytics(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const { rows: [counts] } = await getPool().query<WorkspaceCounts>(
    `SELECT 'booking' = ANY(o.enabled_modules) AS booking,
        CASE WHEN 'inventory' = ANY(o.enabled_modules) THEN (
          SELECT jsonb_build_object(
            'products', (SELECT count(*) FROM app.inventory_products p WHERE p.organization_id = o.id),
            'variants', count(*),
            'outOfStock', count(*) FILTER (WHERE v.quantity = 0)
          )
          FROM app.inventory_variants v WHERE v.organization_id = o.id
        ) END AS inventory,
        CASE WHEN 'knowledge' = ANY(o.enabled_modules) THEN (
          SELECT jsonb_build_object(
            'published', count(*) FILTER (WHERE d.status = 'published'),
            'drafts', count(*) FILTER (WHERE d.status = 'draft')
          )
          FROM app.knowledge_documents d WHERE d.organization_id = o.id
        ) END AS knowledge
      FROM app.organizations o
      JOIN app.memberships m ON m.organization_id = o.id AND m.user_id = $2
        AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE o.id = $1`,
    [actor.organizationId, actor.userId],
  );
  if (!counts) throw new ApiError(404, "organization_not_found", "Organization not found");
  return {
    inventory: counts.inventory,
    knowledge: counts.knowledge,
    booking: counts.booking ? await listMonthlyHistory(actor) : null,
  };
}
