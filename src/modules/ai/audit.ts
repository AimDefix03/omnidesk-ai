import { randomUUID } from "node:crypto";

import type { ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

export type HelpReason = "missing_information" | "unknown_service" | "no_available_slots" | "empty_catalog";

export async function claimAiRequest(actor: ActorContext, model: string): Promise<string> {
  const client = await getPool().connect();
  const id = randomUUID();
  try {
    await client.query("BEGIN");
    const membership = await client.query(
      "SELECT 1 FROM app.memberships WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL FOR SHARE",
      [actor.organizationId, actor.userId],
    );
    if (!membership.rows[0]) throw new ApiError(404, "organization_not_found", "Organization not found");
    const usage = await client.query(
      `INSERT INTO app.ai_daily_usage (organization_id, usage_day, request_count)
       VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (organization_id, usage_day)
       DO UPDATE SET request_count = app.ai_daily_usage.request_count + 1
       WHERE app.ai_daily_usage.request_count < 25
       RETURNING request_count`,
      [actor.organizationId],
    );
    if (!usage.rows[0]) throw new ApiError(429, "ai_daily_limit", "Daily AI request limit reached for this organization");
    await client.query(
      `INSERT INTO app.ai_request_audit (id, organization_id, user_id, model, status)
       VALUES ($1, $2, $3, $4, 'started')`,
      [id, actor.organizationId, actor.userId, model],
    );
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function finishAiRequest(
  actor: ActorContext,
  id: string,
  result: { status: "succeeded" | "failed"; sourceCount: number; toolCalls: number; inputTokens?: number; outputTokens?: number; errorCode?: string; helpReason?: HelpReason },
): Promise<void> {
  await getPool().query(
    `UPDATE app.ai_request_audit
        SET status = $4, source_count = $5, tool_calls = $6,
            input_tokens = $7, output_tokens = $8, error_code = $9,
            help_available = $10, help_reason = $11, completed_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND organization_id = $2 AND user_id = $3 AND status = 'started'`,
    [id, actor.organizationId, actor.userId, result.status, result.sourceCount, result.toolCalls,
      result.inputTokens ?? null, result.outputTokens ?? null, result.errorCode ?? null,
      result.status === "succeeded" && !!result.helpReason,
      result.status === "succeeded" ? result.helpReason ?? null : null],
  );
}
