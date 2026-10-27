import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { getPool } from "./db";
import { ApiError } from "./http";

type AuthAction = "sign-up" | "sign-in";

function authAction(request: Request): AuthAction | null {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname).toLowerCase();
  } catch {
    throw new ApiError(400, "invalid_auth_path", "Invalid authentication path");
  }
  if (path.startsWith("/api/auth/sign-up/") || path === "/api/auth/sign-up") return "sign-up";
  if (path.startsWith("/api/auth/sign-in/") || path === "/api/auth/sign-in") return "sign-in";
  return null;
}

export function authIpGuardEnabled(): boolean {
  return process.env.AUTH_RATE_LIMIT_ENABLED === "true"
    || (process.env.NODE_ENV === "production" && process.env.AUTH_RATE_LIMIT_ENABLED !== "false");
}

export async function limitAuthAttempt(request: Request): Promise<void> {
  const action = authAction(request);
  if (!action || !authIpGuardEnabled()) return;

  const secret = process.env.AUTH_PROXY_SECRET;
  const hashKey = process.env.AUTH_IP_HASH_KEY;
  if (!secret || secret.length < 32 || !hashKey || hashKey.length < 32 || secret === hashKey) {
    throw new ApiError(503, "auth_ip_guard_unconfigured", "Authentication IP protection is not configured");
  }
  const supplied = Buffer.from(request.headers.get("x-auth-proxy-secret") ?? "");
  const expected = Buffer.from(secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new ApiError(403, "untrusted_auth_proxy", "Authentication requires a trusted proxy");
  }
  const ip = request.headers.get("x-auth-client-ip")?.trim() ?? "";
  const version = isIP(ip);
  if (!version) throw new ApiError(403, "invalid_auth_client_ip", "Trusted proxy did not provide a valid client IP");
  const canonicalIp = version === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
  const ipHash = createHmac("sha256", hashKey).update(canonicalIp).digest("hex");
  const window = action === "sign-up" ? "1 hour" : "15 minutes";
  const max = action === "sign-up" ? 10 : 20;
  const result = await getPool().query(
    `INSERT INTO app.auth_ip_limits AS rate (ip_hash, action, attempt_count)
      VALUES ($1, $2, 1)
      ON CONFLICT (ip_hash, action) DO UPDATE SET
        attempt_count = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - $3::interval THEN 1 ELSE rate.attempt_count + 1 END,
        window_started_at = CASE WHEN rate.window_started_at < CURRENT_TIMESTAMP - $3::interval THEN CURRENT_TIMESTAMP ELSE rate.window_started_at END
      WHERE rate.window_started_at < CURRENT_TIMESTAMP - $3::interval
         OR rate.attempt_count < $4::integer
      RETURNING ip_hash`,
    [ipHash, action, window, max],
  );
  if (!result.rows[0]) throw new ApiError(429, "auth_ip_rate_limited", "Too many authentication attempts");
}

export function authLimitError(error: unknown): Response {
  const known = error instanceof ApiError ? error : undefined;
  return Response.json(
    { code: known?.code ?? "internal_error", message: known?.message ?? "Unexpected server error", requestId: randomUUID() },
    { status: known?.status ?? 500, headers: { "cache-control": "no-store" } },
  );
}
