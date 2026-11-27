import { changeAppointment, parseAppointmentChange } from "@/modules/booking/management";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const { id } = await params;
    const input = parseAppointmentChange(id, await readJsonObject(request, ["action", "expectedVersion", "startsAt"]));
    return { body: { appointment: await changeAppointment(actor, input) } };
  });
}
