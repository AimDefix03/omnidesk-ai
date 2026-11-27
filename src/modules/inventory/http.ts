import { requireRole, resolveActor, type ActorContext } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

import { inventoryEditors } from "./catalog";

export function inventoryWrite(
  request: Request,
  keys: string[],
  action: (actor: ActorContext, input: Record<string, unknown>) => Promise<{ status?: number; body: unknown }>,
) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "inventory");
    requireRole(actor, [...inventoryEditors]);
    await limitAppWrite(actor.userId);
    return action(actor, await readJsonObject(request, keys));
  });
}
