import { requireRole, resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { parseWorkspaceSettings, readWorkspaceSettings, updateWorkspaceSettings } from "@/modules/identity/workspace-settings";

export function GET(request: Request) {
  return handleApi(async () => ({ body: { settings: await readWorkspaceSettings(await resolveActor(request)) } }));
}

export function PATCH(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request);
    requireRole(actor, ["owner"]);
    await limitAppWrite(actor.userId);
    const input = parseWorkspaceSettings(await readJsonObject(request, ["name", "timeZone", "expectedVersion", "enabledModules"]));
    return { body: { settings: await updateWorkspaceSettings(actor, input) } };
  });
}
