import { betterAuth } from "better-auth";

import { getPool } from "./db";
import { authIpGuardEnabled } from "./auth-ip-limit";
import { verificationEmailConfig } from "./verification-email";

function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  const baseURL = process.env.BETTER_AUTH_URL;
  if (!secret || secret.length < 32 || !baseURL) {
    throw new Error("BETTER_AUTH_SECRET (32+ chars) and BETTER_AUTH_URL are required");
  }
  const verification = verificationEmailConfig(baseURL);
  return betterAuth({
    database: getPool(),
    secret,
    baseURL,
    disabledPaths: verification.resendViaSignInOnly ? ["/send-verification-email"] : undefined,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: verification.enabled,
      autoSignIn: !verification.enabled,
    },
    emailVerification: verification.enabled ? {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: false,
      expiresIn: verification.expiresIn,
      sendVerificationEmail: verification.sendVerificationEmail,
    } : undefined,
    rateLimit: {
      enabled: process.env.NODE_ENV === "production",
      customRules: authIpGuardEnabled() ? { "/sign-up/*": false, "/sign-in/*": false } : undefined,
    },
    advanced: { database: { generateId: "uuid" } },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;

export function getAuth(): ReturnType<typeof createAuth> {
  return (instance ??= createAuth());
}
