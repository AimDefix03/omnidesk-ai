import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request);
    return { body: { organization: { ...actor.organization, role: actor.role } } };
  });
}
