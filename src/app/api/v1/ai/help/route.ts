import { createHelpRequest, listHelpRequests } from "@/modules/ai/help";
import { resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: await listHelpRequests(await resolveActor(request, "assistant"),
    new URL(request.url).searchParams.get("before") ?? undefined) }));
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "assistant");
    await limitAppWrite(actor.userId);
    const body = await readJsonObject(request, ["requestId"]);
    const result = await createHelpRequest(actor, typeof body.requestId === "string" ? body.requestId : "");
    return { status: result.replayed ? 200 : 201, body: result };
  });
}
