import { getPool } from "./db";
import { ApiError } from "./http";

const requestLimit = 60;

export async function limitAppWrite(userId: string): Promise<void> {
  const result = await getPool().query(
    `INSERT INTO app.app_user_limits AS rate (user_id, request_count)
      VALUES ($1, 1)
      ON CONFLICT (user_id) DO UPDATE SET
        request_count = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN 1 ELSE rate.request_count + 1 END,
        window_started_at = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN CURRENT_TIMESTAMP ELSE rate.window_started_at END
      WHERE rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour'
         OR rate.request_count < $2::integer
      RETURNING user_id`,
    [userId, requestLimit],
  );
  if (!result.rows[0]) throw new ApiError(429, "app_user_rate_limited", "Application write limit reached");
}
