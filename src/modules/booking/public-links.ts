import { createHash, randomBytes } from "node:crypto";

import type { ActorContext, Role } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";
import type { WorkspaceModule } from "@/modules/identity/workspace-modules";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

type LinkRow = { id: string; created_at: Date; expires_at: Date; revoked_at: Date | null };

export async function listPublicLinks(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<LinkRow>(
    `SELECT l.id, l.created_at, l.expires_at, l.revoked_at FROM app.public_booking_links l
      JOIN app.memberships m ON m.organization_id = l.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
     WHERE l.organization_id = $1 ORDER BY l.created_at DESC LIMIT 30`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map((row) => ({ id: row.id, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null }));
}

export async function createPublicLink(actor: ActorContext) {
  requireRole(actor, ["owner", "admin"]);
  const token = randomBytes(32).toString("base64url");
  const result = await getPool().query<{ id: string; expires_at: Date }>(
    `INSERT INTO app.public_booking_links (organization_id, token_hash, created_by_user_id, expires_at)
      SELECT m.organization_id, $3, m.user_id, CURRENT_TIMESTAMP + INTERVAL '30 days'
        FROM app.memberships m
        WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        FOR SHARE OF m
      RETURNING id, expires_at`,
    [actor.organizationId, actor.userId, hashToken(token)],
  );
  if (!result.rows[0]) throw new ApiError(403, "forbidden", "Insufficient permissions");
  return { id: result.rows[0].id, token, expiresAt: result.rows[0].expires_at.toISOString() };
}

export async function revokePublicLink(actor: ActorContext, id: string) {
  requireRole(actor, ["owner", "admin"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_booking_link", "Invalid booking link selector");
  const result = await getPool().query(
    `UPDATE app.public_booking_links l SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP)
      WHERE l.organization_id = $1 AND l.id = $3
        AND EXISTS (SELECT 1 FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL AND role IN ('owner', 'admin'))
      RETURNING id`,
    [actor.organizationId, actor.userId, id],
  );
  if (!result.rows[0]) throw new ApiError(404, "booking_link_not_found", "Booking link not found");
  return { id };
}

export async function resolvePublicLink(token: string, countAsBooking = false): Promise<{ actor: ActorContext; tokenHash: string }> {
  if (process.env.PUBLIC_BOOKING_ENABLED !== "true" || !tokenPattern.test(token)) {
    throw new ApiError(404, "booking_link_not_found", "Booking link not found");
  }
  const tokenHash = hashToken(token);
  const result = await getPool().query<{
    id: string; organization_id: string; created_by_user_id: string; name: string; time_zone: string;
    role: Role; enabled_modules: WorkspaceModule[];
  }>(
    `SELECT l.id, l.organization_id, l.created_by_user_id, o.name, o.time_zone, o.enabled_modules, m.role
       FROM app.public_booking_links l
       JOIN app.organizations o ON o.id = l.organization_id
       JOIN app.memberships m ON m.organization_id = l.organization_id AND m.user_id = l.created_by_user_id AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE l.token_hash = $1 AND l.revoked_at IS NULL AND l.expires_at > CURRENT_TIMESTAMP
        AND 'booking' = ANY(o.enabled_modules)`,
    [tokenHash],
  );
  const row = result.rows[0];
  if (!row) throw new ApiError(404, "booking_link_not_found", "Booking link not found");
  const limit = await getPool().query(
    `UPDATE app.public_booking_links SET
       request_count = CASE WHEN window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN 1 ELSE request_count + 1 END,
       booking_count = CASE WHEN window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN $3::integer ELSE booking_count + $3::integer END,
       window_started_at = CASE WHEN window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN CURRENT_TIMESTAMP ELSE window_started_at END
      WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP
        AND (window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' OR (request_count < 200 AND booking_count + $3::integer <= 20))
      RETURNING id`,
    [row.id, tokenHash, countAsBooking ? 1 : 0],
  );
  if (!limit.rows[0]) throw new ApiError(429, "booking_link_rate_limited", "Booking link request limit reached");
  return {
    actor: { userId: row.created_by_user_id, organizationId: row.organization_id, role: row.role,
      organization: { id: row.organization_id, name: row.name, timeZone: row.time_zone, enabledModules: row.enabled_modules } },
    tokenHash,
  };
}
