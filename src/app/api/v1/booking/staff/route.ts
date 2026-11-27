import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { createStaff, parseStaff } from "@/modules/booking/catalog";
import { limitBookingMutation } from "@/modules/booking/user-limit";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const input = parseStaff(await readJsonObject(request, ["displayName"]));
    return { status: 201, body: { staff: await createStaff(actor, input) } };
  });
}
