import { requireRole, uuidPattern, type ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import { inventoryEditors, inventoryId, inventoryQuantityMax } from "./catalog";

type Movement = { actor_user_id: string; delta: number; quantity_after: number; created_at: Date };

export function parseInventoryAdjustment(input: Record<string, unknown>) {
  const { delta, operationId } = input;
  if (typeof delta !== "number" || !Number.isInteger(delta) || delta === 0 || Math.abs(delta) > inventoryQuantityMax
    || typeof operationId !== "string" || !uuidPattern.test(operationId)) {
    throw new ApiError(422, "invalid_inventory_adjustment", "A nonzero integer change and an operation ID are required");
  }
  return { delta, operationId };
}

export async function adjustInventoryStock(actor: ActorContext, variantId: string, input: ReturnType<typeof parseInventoryAdjustment>) {
  requireRole(actor, [...inventoryEditors]);
  inventoryId(variantId);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const scope = [actor.organizationId, variantId];
    const { rows: [variant] } = await client.query<{ quantity: number }>(
      `SELECT v.quantity FROM app.inventory_variants v
        JOIN app.memberships m ON m.organization_id = v.organization_id AND m.user_id = $3 AND m.revoked_at IS NULL
        WHERE v.organization_id = $1 AND v.id = $2 AND m.role IN ('owner', 'admin')
        FOR NO KEY UPDATE OF v FOR SHARE OF m`, [...scope, actor.userId],
    );
    if (!variant) throw new ApiError(404, "inventory_variant_not_found", "Variant not found");

    const operation = [...scope, input.operationId];
    const { rows: [previous] } = await client.query<Movement>(
      `SELECT actor_user_id, delta, quantity_after, created_at FROM app.inventory_movements
        WHERE organization_id = $1 AND variant_id = $2 AND operation_id = $3`, operation,
    );
    let movement = previous;
    if (previous) {
      if (previous.actor_user_id !== actor.userId || previous.delta !== input.delta) {
        throw new ApiError(409, "inventory_operation_conflict", "Operation ID is already in use");
      }
    } else {
      const quantity = variant.quantity + input.delta;
      if (quantity < 0 || quantity > inventoryQuantityMax) {
        throw new ApiError(409, "inventory_quantity_out_of_range", "Adjustment would exceed the quantity limits");
      }
      await client.query(
        "UPDATE app.inventory_variants SET quantity = $3 WHERE organization_id = $1 AND id = $2", [...scope, quantity],
      );
      const result = await client.query<Movement>(
        `INSERT INTO app.inventory_movements (organization_id, variant_id, operation_id, actor_user_id, delta, quantity_after)
          VALUES ($1, $2, $3, $4, $5, $6) RETURNING actor_user_id, delta, quantity_after, created_at`,
        [...operation, actor.userId, input.delta, quantity],
      );
      movement = result.rows[0];
    }
    await client.query("COMMIT");
    return { operationId: input.operationId, delta: movement.delta, quantityAfter: movement.quantity_after, createdAt: movement.created_at.toISOString() };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
