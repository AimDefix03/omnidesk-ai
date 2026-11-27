import { resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { assertDocumentWriteAccess, setDocumentStatus } from "@/modules/knowledge/documents";

export const runtime = "nodejs";

export function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "knowledge");
    const { id } = await context.params;
    await assertDocumentWriteAccess(actor, id);
    await limitAppWrite(actor.userId);
    const input = await readJsonObject(request, ["status"]);
    if (input.status !== "draft" && input.status !== "published") {
      return { status: 422, body: { code: "invalid_status", message: "Expected draft or published" } };
    }
    return { body: { document: await setDocumentStatus(actor, id, input.status) } };
  });
}
