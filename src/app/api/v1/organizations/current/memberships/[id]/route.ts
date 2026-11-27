import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { changeMembershipAccess, parseMembershipChange } from "@/modules/identity/membership-access";

export function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    await limitAppWrite(actor.userId);
    const change = parseMembershipChange(await readJsonObject(request, ["action", "role", "expectedVersion"]));
    return { body: { membership: await changeMembershipAccess(actor, (await params).id, change) } };
  });
}
