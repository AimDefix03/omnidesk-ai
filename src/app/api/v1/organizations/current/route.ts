import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request);
    const { id, name, timeZone } = actor.organization;
    return { body: { organization: { id, name, timeZone, role: actor.role } } };
  });
}
