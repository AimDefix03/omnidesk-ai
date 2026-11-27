import { authenticatedUserId } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { acceptInvitation } from "@/modules/identity/invitations";

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const userId = await authenticatedUserId(request);
    await limitAppWrite(userId);
    const { token } = await readJsonObject(request, ["token"]);
    return { body: await acceptInvitation(userId, token) };
  });
}
