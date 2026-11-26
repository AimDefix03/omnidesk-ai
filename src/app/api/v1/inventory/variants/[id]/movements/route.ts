import { inventoryWrite } from "@/modules/inventory/http";
import { adjustInventoryStock, parseInventoryAdjustment } from "@/modules/inventory/stock";

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return inventoryWrite(request, ["delta", "operationId"], async (actor, input) => ({
    body: { movement: await adjustInventoryStock(actor, (await params).id, parseInventoryAdjustment(input)) },
  }));
}
