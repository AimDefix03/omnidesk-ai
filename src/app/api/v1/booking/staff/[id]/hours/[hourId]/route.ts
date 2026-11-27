import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";
import { removeWeeklyHours } from "@/modules/booking/catalog";
import { limitBookingMutation } from "@/modules/booking/user-limit";

export const runtime = "nodejs";

export function DELETE(request: Request, { params }: { params: Promise<{ id: string; hourId: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const { id, hourId } = await params;
    return { body: { removed: await removeWeeklyHours(actor, id, hourId) } };
  });
}
