import { createAppointment, parseBooking } from "@/modules/booking/appointments";
import { limitPublicBookingIp } from "@/modules/booking/public-ip-limit";
import { resolvePublicLink } from "@/modules/booking/public-links";
import { ApiError, assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    await limitPublicBookingIp(request.headers, true);
    const { actor, tokenHash } = await resolvePublicLink((await params).token, true);
    const input = parseBooking(await readJsonObject(request, ["serviceId", "staffId", "startsAt", "customer", "confirmed"]), request.headers.get("idempotency-key"));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerContact)) {
      throw new ApiError(422, "invalid_customer_email", "A customer email is required for public booking");
    }
    const result = await createAppointment(actor, input, tokenHash);
    return { status: result.replayed ? 200 : 201, body: result };
  });
}
