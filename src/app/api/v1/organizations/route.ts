import { authenticatedUserId } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { createOrganization, listOrganizations, parseOrganization } from "@/modules/identity/organizations";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleApi(async () => {
    const userId = await authenticatedUserId(request);
    return { body: { organizations: await listOrganizations(userId) } };
  });
}

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const userId = await authenticatedUserId(request);
    await limitAppWrite(userId);
    const input = parseOrganization(await readJsonObject(request, ["name", "timeZone"]));
    return { status: 201, body: { organization: await createOrganization(userId, input) } };
  });
}
