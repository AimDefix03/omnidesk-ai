import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";

import { requireRole, uuidPattern, type ActorContext } from "./actor";
import { getPool } from "./db";
import { ApiError } from "./http";

type InviteRole = "admin" | "member";
type InvitationSummary = {
  id: string; role: InviteRole; recipient_email: string; expires_at: Date;
  status: "accepted" | "revoked" | "expired" | "pending";
};
type Invitation = {
  id: string; role: InviteRole; organization_id: string; created_by_user_id: string; accepted_at: Date | null; verified: boolean;
};

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const invitationPageSize = 30;
const olderThanRevocation = `EXISTS (
  SELECT 1 FROM app.memberships membership
    JOIN public."user" recipient ON recipient.id = membership.user_id AND lower(recipient.email) = i.recipient_email
   WHERE membership.organization_id = i.organization_id AND membership.revoked_at >= i.created_at
)`;

export function parseInvitationPage(value: string | null): number {
  if (value === null) return 1;
  if (!/^[1-9]\d{0,6}$/.test(value)) throw new ApiError(400, "invalid_page", "Invalid invitations page");
  return Number(value);
}

export function parseInvitation(input: Record<string, unknown>): { email: string; role: InviteRole } {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[\x21-\x3f\x41-\x7e]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)
    || (input.role !== "member" && input.role !== "admin")) {
    throw new ApiError(422, "invalid_invitation", "Provide a valid recipient email and role");
  }
  return { email, role: input.role };
}

async function lockOwner(client: PoolClient, organizationId: string, userId: string): Promise<boolean> {
  const result = await client.query(
    "SELECT 1 FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' AND revoked_at IS NULL FOR SHARE",
    [organizationId, userId],
  );
  return result.rowCount === 1;
}

function unavailable(): ApiError {
  return new ApiError(404, "invitation_unavailable", "Invitation is not available");
}

export async function listInvitations(actor: ActorContext, page: number) {
  requireRole(actor, ["owner"]);
  const { rows } = await getPool().query<InvitationSummary>(
    `SELECT i.id, i.role, i.recipient_email, i.expires_at,
        CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted'
             WHEN i.revoked_at < i.expires_at THEN 'revoked'
             WHEN i.expires_at <= statement_timestamp() THEN 'expired'
             WHEN ${olderThanRevocation} THEN 'revoked'
             ELSE 'pending' END AS status
      FROM app.team_invitations i
      JOIN app.memberships m ON m.organization_id = i.organization_id AND m.user_id = $2
        AND m.role = 'owner' AND m.revoked_at IS NULL
      WHERE i.organization_id = $1
      ORDER BY i.created_at DESC, i.id DESC LIMIT $3 OFFSET $4`,
    [actor.organizationId, actor.userId, invitationPageSize + 1, (page - 1) * invitationPageSize],
  );
  return {
    invitations: rows.slice(0, invitationPageSize).map((row) => ({
      id: row.id, role: row.role, email: row.recipient_email, expiresAt: row.expires_at.toISOString(),
      status: row.status,
    })),
    hasMore: rows.length > invitationPageSize,
  };
}

export async function createInvitation(actor: ActorContext, input: ReturnType<typeof parseInvitation>) {
  requireRole(actor, ["owner"]);
  const token = randomBytes(32).toString("base64url");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (!await lockOwner(client, actor.organizationId, actor.userId)) {
      throw new ApiError(403, "forbidden", "Insufficient permissions");
    }
    await client.query(
      `UPDATE app.team_invitations i SET revoked_at = statement_timestamp()
        WHERE i.organization_id = $1 AND i.recipient_email = $2 AND i.accepted_at IS NULL AND i.revoked_at IS NULL
          AND (i.expires_at <= statement_timestamp() OR ${olderThanRevocation})`,
      [actor.organizationId, input.email],
    );
    const { rows: [created] } = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.team_invitations (organization_id, recipient_email, role, created_by_user_id, token_hash, expires_at)
        VALUES ($1, $2, $3, $4, $5, statement_timestamp() + INTERVAL '168 hours')
        ON CONFLICT (organization_id, recipient_email) WHERE accepted_at IS NULL AND revoked_at IS NULL
        DO NOTHING RETURNING id, expires_at`,
      [actor.organizationId, input.email, input.role, actor.userId, hashToken(token)],
    );
    if (!created) throw new ApiError(409, "invitation_pending", "There is already a pending invitation for this address");
    await client.query("COMMIT");
    return { id: created.id, token, expiresAt: created.expires_at.toISOString() };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function revokeInvitation(actor: ActorContext, id: string) {
  requireRole(actor, ["owner"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_invitation", "Invalid invitation selector");
  const result = await getPool().query(
    `UPDATE app.team_invitations i SET revoked_at = COALESCE(i.revoked_at, statement_timestamp())
      WHERE i.id = $3 AND i.organization_id = $1 AND i.accepted_at IS NULL
        AND EXISTS (SELECT 1 FROM app.memberships m WHERE m.organization_id = i.organization_id
          AND m.user_id = $2 AND m.role = 'owner' AND m.revoked_at IS NULL)
      RETURNING i.id`,
    [actor.organizationId, actor.userId, id],
  );
  if (!result.rows[0]) throw unavailable();
  return { id };
}

export async function acceptInvitation(userId: string, token: unknown) {
  if (typeof token !== "string" || !tokenPattern.test(token)) throw unavailable();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const tokenHash = hashToken(token);
    // Issuance, acceptance and revocation all lock the owner before changing access.
    const owner = await client.query(
      `SELECT 1 FROM app.team_invitations i
        JOIN app.memberships m ON m.organization_id = i.organization_id AND m.user_id = i.created_by_user_id
          AND m.role = 'owner' AND m.revoked_at IS NULL
        JOIN public."user" u ON u.id = $2 AND lower(u.email) = i.recipient_email
        WHERE i.token_hash = $1 AND i.revoked_at IS NULL FOR SHARE OF m`, [tokenHash, userId],
    );
    if (!owner.rowCount) throw unavailable();
    const { rows: [invite] } = await client.query<Invitation>(
      `SELECT i.id, i.organization_id, i.role, i.accepted_at, i.created_by_user_id, u."emailVerified" AS verified
        FROM app.team_invitations i
        JOIN public."user" u ON u.id = $2 AND lower(u.email) = i.recipient_email
        WHERE i.token_hash = $1 AND i.revoked_at IS NULL
          AND (i.accepted_by_user_id IS NULL OR i.accepted_by_user_id = $2)
          AND (i.accepted_at IS NOT NULL OR i.expires_at > statement_timestamp())
        FOR UPDATE OF i FOR SHARE OF u`, [tokenHash, userId],
    );
    if (!invite) throw unavailable();
    if (!invite.verified) throw new ApiError(403, "invitation_email_unverified", "Verify the recipient email before joining");

    if (!invite.accepted_at) {
      await client.query(
        `INSERT INTO app.memberships AS member (organization_id, user_id, role, added_by_user_id) VALUES ($1, $2, $3, $4)
          ON CONFLICT (organization_id, user_id) DO UPDATE
            SET role = EXCLUDED.role, revoked_at = NULL, access_version = member.access_version + 1
            WHERE member.revoked_at < (SELECT created_at FROM app.team_invitations WHERE organization_id = $1 AND id = $5)`,
        [invite.organization_id, userId, invite.role, invite.created_by_user_id, invite.id],
      );
    }
    const membership = await client.query(
      "SELECT 1 FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [invite.organization_id, userId],
    );
    if (!membership.rowCount) throw unavailable();
    if (!invite.accepted_at) {
      const updated = await client.query(
        `UPDATE app.team_invitations SET accepted_at = statement_timestamp(), accepted_by_user_id = $3
          WHERE organization_id = $1 AND id = $2 AND expires_at > statement_timestamp()`,
        [invite.organization_id, invite.id, userId],
      );
      if (!updated.rowCount) throw unavailable();
    }
    await client.query("COMMIT");
    return { organizationId: invite.organization_id };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
