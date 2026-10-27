import { afterEach, describe, expect, it, vi } from "vitest";

import { verificationEmailConfig } from "./verification-email";

afterEach(() => vi.unstubAllEnvs());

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
});
