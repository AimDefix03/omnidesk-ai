import { authenticatedUserId, resolveActorForUser } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";
import { exportInventory } from "@/modules/inventory/export";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActorForUser(await authenticatedUserId(request), new URL(request.url).searchParams.get("org"), "inventory");
    const csv = await exportInventory(actor);
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="inventario.csv"',
        "x-content-type-options": "nosniff",
      },
    });
  });
}
