import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

const requestLimit = 100;
const bookingLimit = 10;

function trustedIp(headers: Headers): string {
  const proxySecret = process.env.PUBLIC_BOOKING_PROXY_SECRET;
  const hashKey = process.env.PUBLIC_BOOKING_IP_HASH_KEY;
  if (!proxySecret || proxySecret.length < 32 || !hashKey || hashKey.length < 32) {
    throw new ApiError(503, "public_booking_ip_guard_unconfigured", "Public booking IP protection is not configured");
  }
  const supplied = headers.get("x-booking-proxy-secret") ?? "";
  const expected = Buffer.from(proxySecret);
  const actual = Buffer.from(supplied);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new ApiError(403, "untrusted_booking_proxy", "Public booking requires a trusted proxy");
  }
  const ip = headers.get("x-booking-client-ip")?.trim() ?? "";
  const version = isIP(ip);
  if (!version) throw new ApiError(403, "invalid_booking_client_ip", "Trusted proxy did not provide a valid client IP");
  const canonicalIp = version === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
  return createHmac("sha256", hashKey).update(canonicalIp).digest("hex");
}

export async function limitPublicBookingIp(headers: Headers, countAsBooking = false): Promise<void> {
  if (process.env.PUBLIC_BOOKING_ENABLED !== "true") {
    throw new ApiError(404, "booking_link_not_found", "Booking link not found");
  }
  const ipHash = trustedIp(headers);
  const result = await getPool().query(
    `INSERT INTO app.public_booking_ip_limits AS rate (ip_hash, request_count, booking_count)
      VALUES ($1, 1, $2::integer)
      ON CONFLICT (ip_hash) DO UPDATE SET
        request_count = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN 1 ELSE rate.request_count + 1 END,
        booking_count = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN $2::integer ELSE rate.booking_count + $2::integer END,
        window_started_at = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour' THEN CURRENT_TIMESTAMP ELSE rate.window_started_at END
      WHERE rate.window_started_at < CURRENT_TIMESTAMP - INTERVAL '1 hour'
         OR (rate.request_count < $3::integer AND rate.booking_count + $2::integer <= $4::integer)
      RETURNING ip_hash`,
    [ipHash, countAsBooking ? 1 : 0, requestLimit, bookingLimit],
  );
  if (!result.rows[0]) throw new ApiError(429, "booking_ip_rate_limited", "Public booking request limit reached");
}
