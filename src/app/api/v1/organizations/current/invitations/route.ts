import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { createInvitation, listInvitations, parseInvitation, parseInvitationPage } from "@/modules/identity/invitations";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    const page = parseInvitationPage(new URL(request.url).searchParams.get("page"));
    return { body: await listInvitations(actor, page) };
  });
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    await limitAppWrite(actor.userId);
    const invitation = await createInvitation(actor, parseInvitation(await readJsonObject(request, ["email", "role"])));
    return { status: 201, body: { invitation } };
  });
}
