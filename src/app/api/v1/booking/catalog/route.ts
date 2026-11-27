import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";
import { listCatalog } from "@/modules/booking/catalog";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: await listCatalog(await resolveActor(request, "booking")) }));
}
