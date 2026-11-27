import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { createDraft, listDocuments, parseDocument } from "@/modules/knowledge/documents";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const actor = await resolveActor(request, "knowledge");
    return { body: { documents: await listDocuments(actor) } };
  });
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "knowledge");
    requireRole(actor, ["owner", "admin"]);
    await limitAppWrite(actor.userId);
    const input = parseDocument(await readJsonObject(request, ["title", "body"]));
    return { status: 201, body: { document: await createDraft(actor, input) } };
  });
}
