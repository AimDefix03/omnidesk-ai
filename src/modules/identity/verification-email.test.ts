import { afterEach, describe, expect, it, vi } from "vitest";

import { verificationEmailConfig } from "./verification-email";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("verification email configuration", () => {
  it("fails closed in production without a transport, even on loopback", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_VERIFICATION_MODE", undefined);
    expect(() => verificationEmailConfig("http://127.0.0.1:3000")).toThrow();
  });

  it("does not allow disabling verification on a public origin", () => {
    vi.stubEnv("AUTH_VERIFICATION_MODE", "off");
    expect(() => verificationEmailConfig("https://example.com")).toThrow();
  });

  it("allows a local sink only when both endpoints are loopback", () => {
    vi.stubEnv("AUTH_VERIFICATION_MODE", "local-http");
    vi.stubEnv("AUTH_VERIFICATION_SINK_URL", "http://127.0.0.1:4000/capture");
    expect(verificationEmailConfig("http://127.0.0.1:3000").enabled).toBe(true);
    expect(() => verificationEmailConfig("https://example.com")).toThrow();
    vi.stubEnv("AUTH_VERIFICATION_SINK_URL", "https://example.com/capture");
    expect(() => verificationEmailConfig("http://127.0.0.1:3000")).toThrow();
  });

  it("requires HTTPS and a configured single sender for Resend", () => {
    vi.stubEnv("AUTH_VERIFICATION_MODE", "resend");
    vi.stubEnv("RESEND_API_KEY", undefined);
    vi.stubEnv("RESEND_FROM_EMAIL", "accesso@example.invalid");
    expect(() => verificationEmailConfig("https://taskkpilot.example")).toThrow(/RESEND_API_KEY/);
    vi.stubEnv("RESEND_API_KEY", "test-key");
    expect(() => verificationEmailConfig("http://taskkpilot.example")).toThrow(/HTTPS origin/);
    expect(() => verificationEmailConfig("https://taskkpilot.example/something")).toThrow(/HTTPS origin/);
    vi.stubEnv("RESEND_FROM_EMAIL", "one@example.invalid,two@example.invalid");
    expect(() => verificationEmailConfig("https://taskkpilot.example")).toThrow(/sender address/);
  });

  it("rejects foreign links and reports provider failures without response content or credentials", async () => {
    vi.stubEnv("AUTH_VERIFICATION_MODE", "resend");
    vi.stubEnv("AUTH_VERIFICATION_TTL_SECONDS", "120");
    vi.stubEnv("RESEND_API_KEY", "private-test-key");
    vi.stubEnv("RESEND_FROM_EMAIL", "accesso@example.invalid");
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response("sensitive provider response", { status: 429 }));
    vi.stubGlobal("fetch", send);
    const config = verificationEmailConfig("https://taskkpilot.example");
    if (!config.enabled) throw new Error("Verification disabled");
    expect(config.expiresIn).toBe(120);
    const user = { email: "utente@example.invalid" };
    await expect(config.sendVerificationEmail({ user, url: "https://other.example/api/auth/verify-email?token=secret" }))
      .rejects.toThrow("Verification link does not match the configured identity origin");
    expect(send).not.toHaveBeenCalled();
    const url = "https://taskkpilot.example/api/auth/verify-email?token=secret";
    await expect(config.sendVerificationEmail({ user, url })).rejects.toEqual(new Error("Verification email delivery failed (HTTP 429)"));
    expect(send).toHaveBeenCalledWith("https://api.resend.com/emails", expect.objectContaining({ redirect: "error" }));
    send.mockRejectedValueOnce(new Error("sensitive connection error"));
    await expect(config.sendVerificationEmail({ user, url })).rejects.toEqual(new Error("Verification email delivery failed"));
  });
});
