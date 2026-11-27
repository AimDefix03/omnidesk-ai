import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";
import { inventoryPage, listInventoryVariants, parseInventoryProduct, renameInventoryProduct } from "@/modules/inventory/catalog";
import { inventoryWrite } from "@/modules/inventory/http";

export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const actor = await resolveActor(request, "inventory");
    const { id } = await params;
    const page = inventoryPage(new URL(request.url).searchParams.get("page"));
    return { body: await listInventoryVariants(actor, id, page) };
  });
}

export function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return inventoryWrite(request, ["name"], async (actor, input) => ({
    body: { product: await renameInventoryProduct(actor, (await params).id, parseInventoryProduct(input)) },
  }));
}
