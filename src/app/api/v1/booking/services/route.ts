import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { createService, parseService } from "@/modules/booking/catalog";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    const input = parseService(await readJsonObject(request, ["name", "durationMinutes", "priceCents"]));
    return { status: 201, body: { service: await createService(actor, input) } };
  });
}
