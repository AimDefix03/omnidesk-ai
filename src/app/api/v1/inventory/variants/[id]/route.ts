import { editInventoryVariant, parseInventoryVariant } from "@/modules/inventory/catalog";
import { inventoryWrite } from "@/modules/inventory/http";

export function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return inventoryWrite(request, ["name", "sku"], async (actor, input) => ({
    body: { variant: await editInventoryVariant(actor, (await params).id, parseInventoryVariant(input)) },
  }));
}
