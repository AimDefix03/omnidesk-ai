import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

import type { HelpReason } from "./audit";

type HelpRow = {
  id: string;
  requester_user_id: string;
  requester_name?: string;
  requester_email?: string;
  ai_request_id: string;
  help_reason?: HelpReason | "previous_request";
  status: "open" | "resolved";
  created_at: Date;
  resolved_at?: Date | null;
  cursor_time?: string;
};

const helpPageSize = 20;
const cursorTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function decodeHelpCursor(cursor?: string): [string, string] | null {
  if (cursor === undefined) return null;
  if (!cursor || cursor.length > 160 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new ApiError(400, "invalid_help_cursor", "Invalid support page cursor");
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== "string" ||
      typeof decoded[1] !== "string" || !cursorTimePattern.test(decoded[0]) || !uuidPattern.test(decoded[1]) ||
      Number.isNaN(Date.parse(decoded[0])) || new Date(decoded[0]).toISOString().slice(0, 19) !== decoded[0].slice(0, 19)) {
      throw new Error("Invalid cursor fields");
    }
    return [decoded[0], decoded[1]];
  } catch {
    throw new ApiError(400, "invalid_help_cursor", "Invalid support page cursor");
  }
}

function mapHelp(row: HelpRow) {
  return { id: row.id, requesterUserId: row.requester_user_id, requestId: row.ai_request_id,
    status: row.status, createdAt: row.created_at.toISOString(),
    ...(row.resolved_at ? { resolvedAt: row.resolved_at.toISOString() } : {}),
    ...(row.requester_name ? { requesterName: row.requester_name } : {}),
    ...(row.requester_email ? { requesterEmail: row.requester_email } : {}),
    ...(row.help_reason ? { reason: row.help_reason } : {}) };
}

function paginateHelpRows(rows: HelpRow[]) {
  const page = rows.slice(0, helpPageSize);
  const last = page.at(-1);
  return { requests: page.map(mapHelp), nextCursor: rows.length > helpPageSize && last?.cursor_time
    ? Buffer.from(JSON.stringify([last.cursor_time, last.id])).toString("base64url") : null };
}

export async function createHelpRequest(actor: ActorContext, requestId: string) {
  if (!uuidPattern.test(requestId)) throw new ApiError(422, "invalid_help_request", "Valid AI request ID required");
  const inserted = await getPool().query<HelpRow>(
    `INSERT INTO app.ai_help_requests (organization_id, requester_user_id, ai_request_id)
     SELECT a.organization_id, a.user_id, a.id FROM app.ai_request_audit a
       JOIN app.memberships m ON m.organization_id = a.organization_id AND m.user_id = a.user_id AND m.revoked_at IS NULL
      WHERE a.id = $3 AND a.organization_id = $1 AND a.user_id = $2 AND a.status = 'succeeded' AND a.help_available
     ON CONFLICT (organization_id, requester_user_id, ai_request_id) DO NOTHING
     RETURNING id, requester_user_id, ai_request_id, status, created_at`,
    [actor.organizationId, actor.userId, requestId],
  );
  if (inserted.rows[0]) return { request: mapHelp(inserted.rows[0]), replayed: false };
  const existing = await getPool().query<HelpRow>(
    `SELECT h.id, h.requester_user_id, h.ai_request_id, h.status, h.created_at
       FROM app.ai_help_requests h
       JOIN app.ai_request_audit a ON a.id = h.ai_request_id AND a.organization_id = h.organization_id AND a.user_id = h.requester_user_id AND a.status = 'succeeded' AND a.help_available
       JOIN app.memberships m ON m.organization_id = h.organization_id AND m.user_id = h.requester_user_id AND m.revoked_at IS NULL
      WHERE h.organization_id = $1 AND h.requester_user_id = $2 AND h.ai_request_id = $3`,
    [actor.organizationId, actor.userId, requestId],
  );
  if (!existing.rows[0]) throw new ApiError(404, "ai_request_not_found", "AI request not found");
  return { request: mapHelp(existing.rows[0]), replayed: true };
}

export async function listHelpRequests(actor: ActorContext, before?: string) {
  requireRole(actor, ["owner", "admin"]);
  const cursor = decodeHelpCursor(before);
  const result = await getPool().query<HelpRow>(
    `SELECT h.id, h.requester_user_id, h.ai_request_id, h.status, h.created_at,
            to_char(h.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
            a.help_reason, u.name AS requester_name, u.email AS requester_email
       FROM app.ai_help_requests h
       JOIN app.memberships manager ON manager.organization_id = h.organization_id AND manager.user_id = $2 AND manager.revoked_at IS NULL AND manager.role IN ('owner', 'admin')
       JOIN app.ai_request_audit a ON a.id = h.ai_request_id AND a.organization_id = h.organization_id AND a.user_id = h.requester_user_id
       JOIN public."user" u ON u.id = h.requester_user_id
      WHERE h.organization_id = $1 AND h.status = 'open'
        AND ($3::timestamptz IS NULL OR (h.created_at, h.id) < ($3::timestamptz, $4::uuid))
      ORDER BY h.created_at DESC, h.id DESC LIMIT ${helpPageSize + 1}`,
    [actor.organizationId, actor.userId, cursor?.[0] ?? null, cursor?.[1] ?? null],
  );
  return paginateHelpRows(result.rows);
}

export async function countOpenHelpRequests(actor: ActorContext): Promise<number> {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<{ count: number }>(
    `SELECT count(*)::int AS count FROM app.ai_help_requests h
       JOIN app.memberships m ON m.organization_id = h.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE h.organization_id = $1 AND h.status = 'open'`,
    [actor.organizationId, actor.userId],
  );
  return result.rows[0]?.count ?? 0;
}

export async function listOwnHelpRequests(actor: ActorContext, before?: string) {
  const cursor = decodeHelpCursor(before);
  const result = await getPool().query<HelpRow>(
    `SELECT h.id, h.requester_user_id, h.ai_request_id, h.status, h.created_at, h.resolved_at,
            to_char(h.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
            a.help_reason
       FROM app.ai_help_requests h
       JOIN app.memberships m ON m.organization_id = h.organization_id AND m.user_id = h.requester_user_id AND m.revoked_at IS NULL
       JOIN app.ai_request_audit a ON a.id = h.ai_request_id AND a.organization_id = h.organization_id AND a.user_id = h.requester_user_id
      WHERE h.organization_id = $1 AND h.requester_user_id = $2
        AND ($3::timestamptz IS NULL OR (h.created_at, h.id) < ($3::timestamptz, $4::uuid))
      ORDER BY h.created_at DESC, h.id DESC LIMIT ${helpPageSize + 1}`,
    [actor.organizationId, actor.userId, cursor?.[0] ?? null, cursor?.[1] ?? null],
  );
  return paginateHelpRows(result.rows);
}

export async function assertHelpResolveAccess(actor: ActorContext, id: string) {
  requireRole(actor, ["owner", "admin"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_help_request", "Invalid help request selector");
  const result = await getPool().query(
    `SELECT 1 FROM app.ai_help_requests h
       JOIN app.memberships m ON m.organization_id = h.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE h.organization_id = $1 AND h.id = $3`,
    [actor.organizationId, actor.userId, id],
  );
  if (!result.rows[0]) throw new ApiError(404, "help_request_not_found", "Help request not found");
}

export async function resolveHelpRequest(actor: ActorContext, id: string) {
  requireRole(actor, ["owner", "admin"]);
  const updated = await getPool().query<HelpRow>(
    `UPDATE app.ai_help_requests h
        SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP, resolved_by_user_id = $2
       FROM app.memberships m
      WHERE h.organization_id = $1 AND h.id = $3 AND h.status = 'open'
        AND m.organization_id = h.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
     RETURNING h.id, h.requester_user_id, h.ai_request_id, h.status, h.created_at`,
    [actor.organizationId, actor.userId, id],
  );
  if (updated.rows[0]) return mapHelp(updated.rows[0]);
  const existing = await getPool().query<HelpRow>(
    `SELECT h.id, h.requester_user_id, h.ai_request_id, h.status, h.created_at
       FROM app.ai_help_requests h
       JOIN app.memberships m ON m.organization_id = h.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE h.organization_id = $1 AND h.id = $3`,
    [actor.organizationId, actor.userId, id],
  );
  if (!existing.rows[0]) throw new ApiError(404, "help_request_not_found", "Help request not found");
  return mapHelp(existing.rows[0]);
}
