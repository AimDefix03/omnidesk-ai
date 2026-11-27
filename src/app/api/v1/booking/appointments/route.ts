import { createAppointment, listUpcomingAppointments, parseBooking } from "@/modules/booking/appointments";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: { appointments: await listUpcomingAppointments(await resolveActor(request, "booking")) } }));
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const input = parseBooking(await readJsonObject(request, ["serviceId", "staffId", "startsAt", "customer", "confirmed"]), request.headers.get("idempotency-key"));
    const result = await createAppointment(actor, input);
    return { status: result.replayed ? 200 : 201, body: result };
  });
}
