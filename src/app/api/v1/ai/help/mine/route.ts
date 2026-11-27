import { listOwnHelpRequests } from "@/modules/ai/help";
import { resolveActor } from "@/modules/identity/actor";
import { handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: await listOwnHelpRequests(await resolveActor(request, "assistant"),
    new URL(request.url).searchParams.get("before") ?? undefined) }));
}
