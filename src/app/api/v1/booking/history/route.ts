import { listMonthlyHistory } from "@/modules/booking/history";
import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: { history: await listMonthlyHistory(await resolveActor(request, "booking")) } }));
}
