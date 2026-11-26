import { createInventoryVariant, parseInventoryVariant } from "@/modules/inventory/catalog";
import { inventoryWrite } from "@/modules/inventory/http";

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return inventoryWrite(request, ["name", "sku"], async (actor, input) => ({
    status: 201,
    body: { variant: await createInventoryVariant(actor, (await params).id, parseInventoryVariant(input)) },
  }));
}
