import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";
import { createInventoryProduct, inventoryPage, listInventoryProducts, parseInventoryProduct } from "@/modules/inventory/catalog";
import { inventoryWrite } from "@/modules/inventory/http";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request, "inventory");
    const page = inventoryPage(new URL(request.url).searchParams.get("page"));
    return { body: await listInventoryProducts(actor, page) };
  });
}

export function POST(request: Request) {
  return inventoryWrite(request, ["name"], async (actor, input) => ({
    status: 201,
    body: { product: await createInventoryProduct(actor, parseInventoryProduct(input)) },
  }));
}
