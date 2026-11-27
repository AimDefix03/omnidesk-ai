import { requireRole, uuidPattern, type ActorContext, type Role } from "./actor";
import { getPool } from "./db";
import { ApiError } from "./http";

type MembershipChange =
  | { action: "change_role"; role: "admin" | "member"; expectedVersion: number }
  | { action: "revoke"; expectedVersion: number };

export function parseMembershipChange(input: Record<string, unknown>): MembershipChange {
  const { action, role, expectedVersion } = input;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2_147_483_647) {
    throw new ApiError(422, "invalid_membership_change", "Invalid membership version or action");
  }
  if (action === "revoke" && role === undefined) return { action, expectedVersion };
  if (action === "change_role" && (role === "member" || role === "admin")) return { action, role, expectedVersion };
  throw new ApiError(422, "invalid_membership_change", "Invalid membership action or role");
}

type MembershipRow = { role: Role; active: boolean; version: number };

export async function changeMembershipAccess(actor: ActorContext, targetId: string, change: MembershipChange) {
  requireRole(actor, ["owner"]);
  if (!uuidPattern.test(targetId)) throw new ApiError(400, "invalid_member", "Invalid member selector");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const owner = await client.query(
      `SELECT 1 FROM app.memberships WHERE organization_id = $1 AND user_id = $2
        AND role = 'owner' AND revoked_at IS NULL FOR NO KEY UPDATE`, [actor.organizationId, actor.userId],
    );
    if (!owner.rowCount) throw new ApiError(403, "forbidden", "Insufficient permissions");

    const scope = [actor.organizationId, targetId];
    const { rows: [current] } = await client.query<MembershipRow>(
      `SELECT role, revoked_at IS NULL AS active, access_version AS version FROM app.memberships
        WHERE organization_id = $1 AND user_id = $2 FOR NO KEY UPDATE`, scope,
    );
    if (!current) throw new ApiError(404, "membership_not_found", "Membership not found");
    if (current.role === "owner") throw new ApiError(403, "owner_access_protected", "Owner access is protected");
    if (change.action === "change_role" && !current.active) {
      throw new ApiError(409, "membership_revoked", "Revoked access requires a new invitation");
    }

    const revoking = change.action === "revoke";
    const role = change.action === "change_role" ? change.role : current.role;
    const changed = revoking ? current.active : role !== current.role;
    let membership = current;
    if (changed) {
      if (change.expectedVersion !== current.version) {
        throw new ApiError(409, "membership_version_conflict", "Membership has changed");
      }
      const { rows: [updated] } = await client.query<MembershipRow>(
        `UPDATE app.memberships SET
           role = $3, revoked_at = CASE WHEN $4::boolean THEN clock_timestamp() ELSE revoked_at END,
           access_version = access_version + 1
          WHERE organization_id = $1 AND user_id = $2
          RETURNING role, revoked_at IS NULL AS active, access_version AS version`,
        [...scope, role, revoking],
      );
      membership = updated;
      if (revoking) {
        await client.query(
          `UPDATE app.team_invitations i SET revoked_at = clock_timestamp()
            FROM public."user" recipient
            WHERE i.organization_id = $1 AND recipient.id = $2 AND i.recipient_email = lower(recipient.email)
              AND i.accepted_at IS NULL AND i.revoked_at IS NULL`,
          scope,
        );
      }
      if (revoking || (current.role === "admin" && role === "member")) {
        await client.query(
          `UPDATE app.public_booking_links SET revoked_at = clock_timestamp()
            WHERE organization_id = $1 AND created_by_user_id = $2 AND revoked_at IS NULL`,
          scope,
        );
      }
    }
    await client.query("COMMIT");
    return { userId: targetId, ...membership };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
