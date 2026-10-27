import { revokePublicLink } from "@/modules/booking/public-links";
import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi } from "@/modules/identity/http";

export const runtime = "nodejs";

export function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    return { body: { link: await revokePublicLink(await resolveActor(request), (await params).id) } };
  });
}
