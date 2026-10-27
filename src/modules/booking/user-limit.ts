import { requireRole, type ActorContext } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

const mutationLimit = 60;

export async function limitBookingMutation(actor: ActorContext): Promise<void> {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query(
    `INSERT INTO app.booking_user_limits AS rate (user_id, mutation_count)
      VALUES ($1, 1)
      ON CONFLICT (user_id) DO UPDATE SET
        mutation_count = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN 1 ELSE rate.mutation_count + 1 END,
        window_started_at = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN CURRENT_TIMESTAMP ELSE rate.window_started_at END
      WHERE rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour'
         OR rate.mutation_count < $2::integer
      RETURNING user_id`,
    [actor.userId, mutationLimit],
  );
  if (!result.rows[0]) throw new ApiError(429, "booking_user_rate_limited", "Booking mutation limit reached");
}
