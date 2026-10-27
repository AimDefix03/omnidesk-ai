import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { addMembership, listMemberships, parseNewMembership } from "@/modules/identity/organizations";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request);
    return { body: { memberships: await listMemberships(actor) } };
  });
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    await limitAppWrite(actor.userId);
    const input = parseNewMembership(await readJsonObject(request, ["userId", "role"]));
    return { status: 201, body: { membership: await addMembership(actor, input) } };
  });
}
