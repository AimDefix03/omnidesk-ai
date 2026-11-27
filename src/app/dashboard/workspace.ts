import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { resolveActorForUser } from "@/modules/identity/actor";
import { getAuth } from "@/modules/identity/auth";
import { ApiError } from "@/modules/identity/http";
import type { WorkspaceModule } from "@/modules/identity/workspace-modules";

export async function loadWorkspace(searchParams: Promise<{ org?: string | string[] }>, workspaceModule?: WorkspaceModule) {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (!session?.user) redirect("/sign-in");
  const query = await searchParams;
  if (typeof query.org !== "string") redirect("/dashboard");
  try {
    return { actor: await resolveActorForUser(session.user.id, query.org, workspaceModule), userName: session.user.name };
  } catch (error) {
    if (error instanceof ApiError && (error.status === 400 || error.status === 404 || error.code === "workspace_module_disabled")) notFound();
    throw error;
  }
}
