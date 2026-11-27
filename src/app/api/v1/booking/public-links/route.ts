import { createPublicLink, listPublicLinks } from "@/modules/booking/public-links";
import { limitBookingMutation } from "@/modules/booking/user-limit";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => ({ body: { links: await listPublicLinks(await resolveActor(request)) } }));
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    return { status: 201, body: { link: await createPublicLink(actor) } };
  });
}
