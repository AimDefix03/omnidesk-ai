import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { assignService } from "@/modules/booking/catalog";

export const runtime = "nodejs";

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    const input = await readJsonObject(request, ["serviceId"]);
    const { id } = await params;
    return { status: 201, body: { assignment: await assignService(actor, id, String(input.serviceId ?? "")) } };
  });
}
