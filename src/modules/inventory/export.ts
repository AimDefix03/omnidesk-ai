import { requireRole, type ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { inventoryEditors } from "./catalog";

const exportLimit = 10_000;

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const text = /^[\s]*[=+\-@＝＋－＠]/u.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export async function exportInventory(actor: ActorContext): Promise<string> {
  requireRole(actor, [...inventoryEditors]);
  const { rows } = await getPool().query<{
    product_name: string;
    variant_name: string | null;
    sku: string | null;
    quantity: number | null;
  }>(
    `SELECT p.name AS product_name, v.name AS variant_name, v.sku, v.quantity
      FROM app.inventory_products p
      LEFT JOIN app.inventory_variants v ON v.organization_id = p.organization_id AND v.product_id = p.id
      WHERE p.organization_id = $1
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = p.organization_id
          AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin'))
      ORDER BY p.name, p.id, v.sku LIMIT $3`,
    [actor.organizationId, actor.userId, exportLimit + 1],
  );
  if (rows.length > exportLimit) throw new ApiError(409, "inventory_export_limit", "Inventory exceeds the CSV export limit");
  const lines = rows.map(({ product_name, variant_name, sku, quantity }) =>
    [product_name, variant_name, sku, quantity].map(csvCell).join(","),
  );
  return ["prodotto,variante,sku,giacenza", ...lines, ""].join("\r\n");
}
