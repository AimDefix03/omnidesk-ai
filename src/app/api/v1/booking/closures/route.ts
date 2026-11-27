import { addClosure, listClosures, parseClosure } from "@/modules/booking/closures";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: { closures: await listClosures(await resolveActor(request, "booking")) } }));
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const input = parseClosure(await readJsonObject(request, ["staffId", "startsLocal", "endsLocal", "reason"]), actor.organization.timeZone);
    return { status: 201, body: { closure: await addClosure(actor, input) } };
  });
}
