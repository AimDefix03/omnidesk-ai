import { revokePublicLink } from "@/modules/booking/public-links";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    await limitBookingMutation(actor);
    return { body: { link: await revokePublicLink(actor, (await params).id) } };
  });
}
