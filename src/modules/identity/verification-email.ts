type VerificationEmail = { user: { email: string }; url: string };

const resendEndpoint = "https://api.resend.com/emails";

function resendVerification(baseURL: string) {
  const base = URL.parse(baseURL);
  if (!base || base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("BETTER_AUTH_URL must be an HTTPS origin for Resend verification");
  }
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim();
  if (!key || /\s/.test(key) || !from || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(from)) {
    throw new Error("Resend verification requires RESEND_API_KEY and a sender address in RESEND_FROM_EMAIL");
  }

  return async ({ user, url }: VerificationEmail) => {
    const link = URL.parse(url);
    if (!link || link.origin !== base.origin || link.username || link.password ||
        link.pathname !== "/api/auth/verify-email" || !link.searchParams.get("token")) {
      throw new Error("Verification link does not match the configured identity origin");
    }
    let response: Response;
    try {
      response = await fetch(resendEndpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          from,
          to: [user.email],
          subject: "Verifica il tuo indirizzo email",
          text: `Apri questo link per verificare la tua email e continuare con OmniDesk AI:\n\n${link.href}\n\nSe non hai richiesto un account, puoi ignorare questo messaggio.`,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new Error("Verification email delivery failed");
    }
    const { ok, status } = response;
    await response.body?.cancel().catch(() => undefined);
    if (!ok) throw new Error(`Verification email delivery failed (HTTP ${status})`);
  };
}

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
  const ttl = Number(process.env.AUTH_VERIFICATION_TTL_SECONDS ?? "3600");
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600) {
    throw new Error("AUTH_VERIFICATION_TTL_SECONDS must be between 1 and 3600");
  }
  if (mode === "resend") {
    return { enabled: true as const, expiresIn: ttl, sendVerificationEmail: resendVerification(baseURL), resendViaSignInOnly: true };
  }
  if (mode !== "local-http" || !localOrigin) {
    throw new Error("A supported email verification transport is required for this origin");
  }
  const sink = loopbackUrl(process.env.AUTH_VERIFICATION_SINK_URL ?? "");
  if (!sink || sink.username || sink.password || sink.hash) {
    throw new Error("AUTH_VERIFICATION_SINK_URL must be a loopback HTTP URL without credentials");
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
