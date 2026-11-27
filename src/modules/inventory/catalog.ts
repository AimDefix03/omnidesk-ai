import { requireRole, uuidPattern, type ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

export const inventoryPageSize = 30;
export const inventoryQuantityMax = 1_000_000_000;
export const inventoryEditors = ["owner", "admin"] as const;

export type InventoryProduct = { id: string; name: string };
export type InventoryVariant = { id: string; name: string; sku: string; quantity: number };

export function inventoryId(id: string): string {
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_resource", "Invalid inventory resource");
  return id;
}

export function inventoryPage(value: string | null): number {
  if (value === null) return 1;
  if (!/^[1-9]\d{0,6}$/.test(value)) throw new ApiError(400, "invalid_page", "Invalid inventory page");
  return Number(value);
}

function catalogName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new ApiError(422, "invalid_inventory_name", "Provide a name of up to 120 characters");
  }
  return name;
}

export function parseInventoryProduct(input: Record<string, unknown>) {
  return { name: catalogName(input.name) };
}

export function normalizeSku(value: unknown): string | null {
  const sku = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sku) ? sku.toUpperCase() : null;
}

export function parseInventoryVariant(input: Record<string, unknown>) {
  const sku = normalizeSku(input.sku);
  if (!sku) throw new ApiError(422, "invalid_inventory_sku", "Provide a valid SKU of up to 64 characters");
  return { name: catalogName(input.name), sku };
}

export async function listInventoryProducts(actor: ActorContext, page: number) {
  const { rows } = await getPool().query<InventoryProduct>(
    `SELECT p.id, p.name FROM app.inventory_products p
      WHERE p.organization_id = $1
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = p.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL)
      ORDER BY p.name, p.id LIMIT $3 OFFSET $4`,
    [actor.organizationId, actor.userId, inventoryPageSize + 1, (page - 1) * inventoryPageSize],
  );
  return { products: rows.slice(0, inventoryPageSize), hasMore: rows.length > inventoryPageSize };
}

export async function listInventoryVariants(actor: ActorContext, productId: string, page: number) {
  inventoryId(productId);
  const { rows } = await getPool().query<{
    product_name: string;
    id: string | null;
    name: string | null;
    sku: string | null;
    quantity: number | null;
  }>(
    `SELECT p.name AS product_name, v.id, v.name, v.sku, v.quantity
      FROM app.inventory_products p
      LEFT JOIN LATERAL (
        SELECT v.id, v.name, v.sku, v.quantity FROM app.inventory_variants v
        WHERE v.organization_id = p.organization_id AND v.product_id = p.id
        ORDER BY v.sku, v.id LIMIT $4 OFFSET $5
      ) v ON true
      WHERE p.organization_id = $1 AND p.id = $3
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = p.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL)
      ORDER BY v.sku, v.id`,
    [actor.organizationId, actor.userId, productId, inventoryPageSize + 1, (page - 1) * inventoryPageSize],
  );
  if (!rows[0]) throw new ApiError(404, "inventory_product_not_found", "Product not found");
  const variants = rows.slice(0, inventoryPageSize).flatMap(({ id, name, sku, quantity }) =>
    id !== null && name !== null && sku !== null && quantity !== null ? [{ id, name, sku, quantity }] : [],
  );
  return { product: { id: productId, name: rows[0].product_name }, variants, hasMore: rows.length > inventoryPageSize };
}

export async function createInventoryProduct(actor: ActorContext, { name }: ReturnType<typeof parseInventoryProduct>) {
  requireRole(actor, [...inventoryEditors]);
  const { rows } = await getPool().query<InventoryProduct>(
    `INSERT INTO app.inventory_products (organization_id, name)
      SELECT m.organization_id, $3 FROM app.memberships m
      WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      RETURNING id, name`,
    [actor.organizationId, actor.userId, name],
  );
  if (!rows[0]) throw new ApiError(403, "forbidden", "Insufficient permissions");
  return rows[0];
}

export async function renameInventoryProduct(actor: ActorContext, id: string, { name }: ReturnType<typeof parseInventoryProduct>) {
  requireRole(actor, [...inventoryEditors]);
  inventoryId(id);
  const { rows } = await getPool().query<InventoryProduct>(
    `UPDATE app.inventory_products p SET name = $4
      WHERE p.organization_id = $1 AND p.id = $3
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = p.organization_id
          AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin'))
      RETURNING p.id, p.name`,
    [actor.organizationId, actor.userId, id, name],
  );
  if (!rows[0]) throw new ApiError(404, "inventory_product_not_found", "Product not found");
  return rows[0];
}

export async function createInventoryVariant(actor: ActorContext, productId: string, { name, sku }: ReturnType<typeof parseInventoryVariant>) {
  requireRole(actor, [...inventoryEditors]);
  inventoryId(productId);
  try {
    const { rows } = await getPool().query<InventoryVariant>(
      `INSERT INTO app.inventory_variants (organization_id, product_id, name, sku)
        SELECT p.organization_id, p.id, $4, $5 FROM app.inventory_products p
        JOIN app.memberships m ON m.organization_id = p.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        WHERE p.organization_id = $1 AND p.id = $3
        RETURNING id, name, sku, quantity`,
      [actor.organizationId, actor.userId, productId, name, sku],
    );
    if (!rows[0]) throw new ApiError(404, "inventory_product_not_found", "Product not found");
    return rows[0];
  } catch (error) {
    if (isInventorySkuConflict(error)) throw new ApiError(409, "inventory_sku_conflict", "SKU already exists");
    throw error;
  }
}

export async function editInventoryVariant(actor: ActorContext, id: string, { name, sku }: ReturnType<typeof parseInventoryVariant>) {
  requireRole(actor, [...inventoryEditors]);
  inventoryId(id);
  try {
    const { rows } = await getPool().query<InventoryVariant>(
      `UPDATE app.inventory_variants v SET name = $4, sku = $5
        WHERE v.organization_id = $1 AND v.id = $3
          AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = v.organization_id
            AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin'))
        RETURNING v.id, v.name, v.sku, v.quantity`,
      [actor.organizationId, actor.userId, id, name, sku],
    );
    if (!rows[0]) throw new ApiError(404, "inventory_variant_not_found", "Variant not found");
    return rows[0];
  } catch (error) {
    if (isInventorySkuConflict(error)) throw new ApiError(409, "inventory_sku_conflict", "SKU already exists");
    throw error;
  }
}

export function isInventorySkuConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505"
    && "constraint" in error && error.constraint === "inventory_variants_organization_id_sku_key";
}

export async function findInventoryBySku(actor: ActorContext, sku: string) {
  const { rows: [stock] } = await getPool().query<{
    sku: string; product_name: string; variant_name: string; quantity: number;
  }>(
    `SELECT v.sku, p.name AS product_name, v.name AS variant_name, v.quantity
      FROM app.inventory_variants v
      JOIN app.inventory_products p ON p.organization_id = v.organization_id AND p.id = v.product_id
      WHERE v.organization_id = $1 AND v.sku = $3
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = v.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL)`,
    [actor.organizationId, actor.userId, sku],
  );
  return stock ? { sku: stock.sku, productName: stock.product_name, variantName: stock.variant_name, quantity: stock.quantity } : null;
}
