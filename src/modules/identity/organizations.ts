import { getPool } from "./db";
import { ApiError } from "./http";
import type { ActorContext, Role } from "./actor";
import { requireRole, uuidPattern } from "./actor";

export function parseOrganization(input: Record<string, unknown>): { name: string; timeZone: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const timeZone = input.timeZone;
  if (!name || name.length > 120 || typeof timeZone !== "string" || timeZone.length > 100) {
    throw new ApiError(422, "invalid_input", "Invalid organization name or time zone");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new ApiError(422, "invalid_input", "Invalid IANA time zone");
  }
  return { name, timeZone };
}

export async function createOrganization(userId: string, input: { name: string; timeZone: string }) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: string; name: string; time_zone: string }>(
      "INSERT INTO app.organizations (name, time_zone) VALUES ($1, $2) RETURNING id, name, time_zone",
      [input.name, input.timeZone],
    );
    const row = result.rows[0];
    await client.query(
      "INSERT INTO app.memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')",
      [row.id, userId],
    );
    await client.query("COMMIT");
    return { id: row.id, name: row.name, timeZone: row.time_zone, role: "owner" as const };
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505" &&
      "constraint" in error && error.constraint === "pilot_single_organization") {
      throw new ApiError(409, "pilot_organization_limit", "The pilot permits a single organization");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function listOrganizations(userId: string) {
  const result = await getPool().query<{ id: string; name: string; time_zone: string; role: Role }>(
    `SELECT o.id, o.name, o.time_zone, m.role
       FROM app.organizations o
       JOIN app.memberships m ON m.organization_id = o.id
      WHERE m.user_id = $1 AND m.revoked_at IS NULL
      ORDER BY o.created_at, o.id`,
    [userId],
  );
  return result.rows.map((row) => ({ id: row.id, name: row.name, timeZone: row.time_zone, role: row.role }));
}

export async function listMemberships(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<{ user_id: string; role: Role }>(
    `SELECT member.user_id, member.role
       FROM app.memberships member
       JOIN app.memberships viewer
         ON viewer.organization_id = member.organization_id
        AND viewer.user_id = $2
        AND viewer.revoked_at IS NULL
        AND viewer.role IN ('owner', 'admin')
      WHERE member.organization_id = $1 AND member.revoked_at IS NULL
      ORDER BY member.created_at, member.user_id`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map((row) => ({ userId: row.user_id, role: row.role }));
}

export async function listTeam(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const { rows } = await getPool().query<{ id: string; name: string; role: Role; active: boolean; version: number }>(
    `SELECT u.id, u.name, member.role, member.revoked_at IS NULL AS active, member.access_version AS version
      FROM app.memberships member
      JOIN public."user" u ON u.id = member.user_id
      JOIN app.memberships viewer ON viewer.organization_id = member.organization_id
        AND viewer.user_id = $2 AND viewer.revoked_at IS NULL AND viewer.role IN ('owner', 'admin')
      WHERE member.organization_id = $1 AND (member.revoked_at IS NULL OR viewer.role = 'owner')
      ORDER BY active DESC, member.created_at, member.user_id`, [actor.organizationId, actor.userId],
  );
  return rows;
}

export function parseNewMembership(input: Record<string, unknown>): { userId: string; role: "admin" | "member" } {
  if (typeof input.userId !== "string" || !uuidPattern.test(input.userId) || (input.role !== "admin" && input.role !== "member")) {
    throw new ApiError(422, "invalid_input", "Invalid user ID or role");
  }
  return { userId: input.userId, role: input.role };
}

export async function addMembership(actor: ActorContext, input: { userId: string; role: "admin" | "member" }) {
  requireRole(actor, ["owner"]);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const owner = await client.query<{ role: Role }>(
      "SELECT role FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL FOR UPDATE",
      [actor.organizationId, actor.userId],
    );
    if (owner.rows[0]?.role !== "owner") {
      throw new ApiError(403, "forbidden", "Insufficient permissions");
    }
    const result = await client.query<{ user_id: string; role: Role }>(
      `INSERT INTO app.memberships (organization_id, user_id, role, added_by_user_id)
       SELECT $1, id, $3, $4 FROM public."user" WHERE id = $2
       RETURNING user_id, role`,
      [actor.organizationId, input.userId, input.role, actor.userId],
    );
    if (!result.rows[0]) {
      throw new ApiError(404, "user_not_found", "User not found");
    }
    await client.query("COMMIT");
    return { userId: result.rows[0].user_id, role: result.rows[0].role };
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new ApiError(409, "membership_exists", "Membership already exists");
    }
    throw error;
  } finally {
    client.release();
  }
}
