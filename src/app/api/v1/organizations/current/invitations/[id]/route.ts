import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";
import { revokeInvitation } from "@/modules/identity/invitations";

export function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    await limitAppWrite(actor.userId);
    return { body: await revokeInvitation(actor, (await params).id) };
  });
}
