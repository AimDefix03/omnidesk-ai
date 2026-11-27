import { getAuth } from "./auth";
import { getPool } from "./db";
import { ApiError } from "./http";
import type { WorkspaceModule } from "./workspace-modules";

export type Role = "owner" | "admin" | "member";
export type ActorContext = {
  userId: string;
  organizationId: string;
  role: Role;
  organization: { id: string; name: string; timeZone: string; enabledModules: WorkspaceModule[] };
};

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function authenticatedUserId(request: Request): Promise<string> {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user?.id || !uuidPattern.test(session.user.id)) {
    throw new ApiError(401, "unauthorized", "Authentication required");
  }
  return session.user.id;
}

export async function resolveActor(request: Request, workspaceModule?: WorkspaceModule): Promise<ActorContext> {
  const userId = await authenticatedUserId(request);
  const organizationId = request.headers.get("x-organization-id");
  return resolveActorForUser(userId, organizationId, workspaceModule);
}

export async function resolveActorForUser(userId: string, organizationId: string | null, workspaceModule?: WorkspaceModule): Promise<ActorContext> {
  if (!organizationId || !uuidPattern.test(organizationId)) {
    throw new ApiError(400, "invalid_organization", "A valid organization selector is required");
  }
  const result = await getPool().query<{
    id: string;
    name: string;
    time_zone: string;
    enabled_modules: WorkspaceModule[];
    role: Role;
  }>(
    `SELECT o.id, o.name, o.time_zone, o.enabled_modules, m.role
       FROM app.organizations o
       JOIN app.memberships m ON m.organization_id = o.id
      WHERE o.id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL`,
    [organizationId, userId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new ApiError(404, "organization_not_found", "Organization not found");
  }
  if (workspaceModule && !row.enabled_modules.includes(workspaceModule)) {
    throw new ApiError(403, "workspace_module_disabled", "This workspace module is disabled");
  }
  return {
    userId,
    organizationId: row.id,
    role: row.role,
    organization: { id: row.id, name: row.name, timeZone: row.time_zone, enabledModules: row.enabled_modules },
  };
}

export function requireRole(actor: ActorContext, allowed: Role[]): void {
  if (!allowed.includes(actor.role)) {
    throw new ApiError(403, "forbidden", "Insufficient permissions");
  }
}
