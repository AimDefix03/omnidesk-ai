type VerificationEmail = { user: { email: string }; url: string };

function loopbackUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

export function verificationEmailConfig(baseURL: string) {
  const localOrigin = loopbackUrl(baseURL);
  const mode = process.env.AUTH_VERIFICATION_MODE ?? (process.env.NODE_ENV === "production" ? "" : "off");
  if (mode === "off") {
    if (!localOrigin) throw new Error("Email verification may be disabled only on a loopback origin");
    return { enabled: false as const };
  }
  if (mode !== "local-http" || !localOrigin) {
    throw new Error("A supported email verification transport is required for this origin");
  }
  const sink = loopbackUrl(process.env.AUTH_VERIFICATION_SINK_URL ?? "");
  if (!sink || sink.username || sink.password || sink.hash) {
    throw new Error("AUTH_VERIFICATION_SINK_URL must be a loopback HTTP URL without credentials");
  }
  const ttl = Number(process.env.AUTH_VERIFICATION_TTL_SECONDS ?? "3600");
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600) {
    throw new Error("AUTH_VERIFICATION_TTL_SECONDS must be between 1 and 3600");
  }
  return {
    enabled: true as const,
    expiresIn: ttl,
    sendVerificationEmail: async ({ user, url }: VerificationEmail) => {
      let response: Response;
      try {
        response = await fetch(sink, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: user.email, url }),
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw new Error("Local verification email delivery failed");
      }
      if (!response.ok) throw new Error("Local verification email delivery failed");
    },
  };
}
