import { findAvailableSlots, parseAvailabilityQuery } from "@/modules/booking/availability";
import { limitPublicBookingIp } from "@/modules/booking/public-ip-limit";
import { resolvePublicLink } from "@/modules/booking/public-links";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  return handleApi(async () => {
    await limitPublicBookingIp(request.headers);
    const { actor } = await resolvePublicLink((await params).token);
    return { body: await findAvailableSlots(actor, parseAvailabilityQuery(new URL(request.url))) };
  });
}
