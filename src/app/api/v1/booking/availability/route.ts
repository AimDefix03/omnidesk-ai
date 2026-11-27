import { findAvailableSlots, parseAvailabilityQuery } from "@/modules/booking/availability";
import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request, "booking");
    const query = parseAvailabilityQuery(new URL(request.url));
    return { body: await findAvailableSlots(actor, query) };
  });
}
