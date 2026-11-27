import { assertHelpResolveAccess, resolveHelpRequest } from "@/modules/ai/help";
import { resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { ApiError, assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "assistant");
    const { id } = await context.params;
    await assertHelpResolveAccess(actor, id);
    await limitAppWrite(actor.userId);
    const body = await readJsonObject(request, ["status"]);
    if (body.status !== "resolved") throw new ApiError(422, "invalid_help_status", "Expected resolved status");
    return { body: { request: await resolveHelpRequest(actor, id) } };
  });
}
