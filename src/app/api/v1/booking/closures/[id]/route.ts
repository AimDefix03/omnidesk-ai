import { removeClosure } from "@/modules/booking/closures";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const { id } = await params;
    return { body: { removed: await removeClosure(actor, id) } };
  });
}
