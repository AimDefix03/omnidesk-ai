import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { chromium } from "playwright";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("MIGRATION_DATABASE_URL and DATABASE_URL are required");

const name = `omnidesk_verify_test_${randomBytes(6).toString("hex")}`;
const sourceUrl = new URL(adminUrl);
sourceUrl.pathname = `/${name}`;
const appUrl = new URL(runtimeUrl);
appUrl.pathname = `/${name}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const admin = new pg.Client({ connectionString: adminUrl });
const database = new pg.Client({ connectionString: sourceUrl.toString() });
const messages = [];
const proxySecret = randomBytes(32).toString("hex");
let adminConnected = false;
let app;
let publicApp;
let sink;
let browser;

async function freePort() {
  const listener = createNetServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${name}"`);
  await database.connect();
  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: sourceUrl.toString() },
    stdio: "ignore",
  });
  if (migration.error || migration.status !== 0) throw new Error("Could not apply email verification test migrations");

  sink = createHttpServer(async (request, response) => {
    if (request.method !== "POST" || !["/capture", "/resend"].includes(request.url)) {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const message = JSON.parse(raw);
    if (request.url === "/resend") {
      const accepted = messages.some((item) => item.transport === "resend");
      messages.push({ ...message, transport: "resend", authorization: request.headers.authorization, accepted });
      response.writeHead(accepted ? 200 : 503).end(accepted ? '{"id":"test-delivery"}' : "private-provider-response");
      return;
    }
    messages.push(message);
    response.writeHead(204).end();
  });
  await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkAddress = sink.address();
  if (!sinkAddress || typeof sinkAddress === "string") throw new Error("Could not start email sink");

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: appUrl.toString(),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: origin,
      AUTH_VERIFICATION_MODE: "local-http",
      AUTH_VERIFICATION_SINK_URL: `http://127.0.0.1:${sinkAddress.port}/capture`,
      AUTH_VERIFICATION_TTL_SECONDS: "10",
      AUTH_RATE_LIMIT_ENABLED: "true",
      AUTH_PROXY_SECRET: proxySecret,
      AUTH_IP_HASH_KEY: randomBytes(32).toString("hex"),
    },
    stdio: "ignore",
  });
  await waitFor(async () => {
    if (app.exitCode !== null) throw new Error("Next exited before readiness");
    const response = await fetch(origin, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  }, "Next");

  async function api(path, { method = "GET", body, cookie, organizationId } = {}) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie) headers.cookie = cookie;
    if (organizationId) headers["x-organization-id"] = organizationId;
    if (method !== "GET") headers.origin = origin;
    if (path.startsWith("/api/auth/") && method === "POST") {
      headers["x-auth-proxy-secret"] = proxySecret;
      headers["x-auth-client-ip"] = "203.0.113.18";
    }
    return fetch(`${origin}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual", signal: AbortSignal.timeout(10000),
    });
  }

  async function signUp(label) {
    const email = `${label}-${randomBytes(5).toString("hex")}@example.invalid`;
    const password = randomBytes(20).toString("base64url");
    const response = await api("/api/auth/sign-up/email", { method: "POST", body: { name: label, email, password } });
    assert.equal(response.status, 200, `${label} signup`);
    const result = await response.json();
    assert.equal(result.token, null, "Signup created a session before verification");
    assert.equal(response.headers.getSetCookie().length, 0, "Signup set a session cookie");
    const message = await waitFor(() => messages.find((item) => item.to === email), `${label} verification email`);
    assert(new URL(message.url).origin === origin);
    return { email, password, url: message.url, id: result.user.id };
  }

  const alice = await signUp("alice");
  const bob = await signUp("bob");
  assert.equal((await database.query('SELECT "emailVerified" FROM public.user WHERE id = $1', [alice.id])).rows[0].emailVerified, false);
  const unverifiedSignIn = await api("/api/auth/sign-in/email", {
    method: "POST", body: { email: alice.email, password: alice.password },
  });
  assert.equal(unverifiedSignIn.status, 403);
  assert.equal((await unverifiedSignIn.json()).code, "EMAIL_NOT_VERIFIED");
  await waitFor(() => messages.filter((item) => item.to === alice.email).length === 2, "sign-in verification resend");
  assert.equal((await api("/api/v1/organizations")).status, 401);
  const duplicate = await api("/api/auth/sign-up/email", {
    method: "POST", body: { name: "Duplicate", email: alice.email, password: randomBytes(20).toString("base64url") },
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).token, null);
  assert.equal((await database.query("SELECT count(*)::int AS count FROM public.user WHERE email = $1", [alice.email])).rows[0].count, 1);

  const bobVerify = await fetch(bob.url, { redirect: "manual" });
  assert.equal(bobVerify.status, 302);
  assert.equal((await database.query('SELECT "emailVerified" FROM public.user WHERE id = $1', [bob.id])).rows[0].emailVerified, true);
  assert.equal((await database.query('SELECT "emailVerified" FROM public.user WHERE id = $1', [alice.id])).rows[0].emailVerified, false,
    "Verification of another user affected Alice");
  const invalid = await api("/api/auth/verify-email?token=invalid");
  assert.equal(invalid.status, 401);

  const aliceVerify = await fetch(alice.url, { redirect: "manual" });
  assert.equal(aliceVerify.status, 302);
  assert.equal((await database.query('SELECT "emailVerified" FROM public.user WHERE id = $1', [alice.id])).rows[0].emailVerified, true);

  async function signIn(user) {
    const response = await api("/api/auth/sign-in/email", { method: "POST", body: { email: user.email, password: user.password } });
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    assert(cookie);
    return cookie;
  }
  const aliceCookie = await signIn(alice);
  const bobCookie = await signIn(bob);
  async function createOrganization(cookie, name) {
    const response = await api("/api/v1/organizations", {
      method: "POST", cookie, body: { name, timeZone: "Europe/Rome" },
    });
    assert.equal(response.status, 201);
    return (await response.json()).organization.id;
  }
  const orgA = await createOrganization(aliceCookie, "Verified A");
  const orgB = await createOrganization(bobCookie, "Verified B");
  assert.equal((await api("/api/v1/organizations/current", { cookie: aliceCookie })).status, 400);
  const crossTenant = await fetch(`${origin}/api/v1/organizations/current`, {
    headers: { cookie: aliceCookie, "x-organization-id": orgB }, signal: AbortSignal.timeout(10000),
  });
  assert.equal(crossTenant.status, 404);
  assert.notEqual(orgA, orgB);

  const expired = await signUp("expired");
  await delay(10500);
  const expiredResponse = await fetch(expired.url, { redirect: "manual" });
  assert.equal(expiredResponse.status, 302);
  assert((expiredResponse.headers.get("location") ?? "").includes("TOKEN_EXPIRED"));
  assert.equal((await database.query('SELECT "emailVerified" FROM public.user WHERE id = $1', [expired.id])).rows[0].emailVerified, false);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    extraHTTPHeaders: { "x-auth-proxy-secret": proxySecret, "x-auth-client-ip": "203.0.113.19" },
  });
  const page = await context.newPage();
  const uiEmail = `browser-${randomBytes(5).toString("hex")}@example.invalid`;
  const uiPassword = randomBytes(20).toString("base64url");
  const beforeInvite = messages.length;
  const invite = await api("/api/v1/organizations/current/invitations", {
    method: "POST", cookie: aliceCookie, organizationId: orgA, body: { email: uiEmail, role: "member" },
  });
  assert.equal(invite.status, 201, "Creating the team invitation failed");
  const { invitation } = await invite.json();
  assert.equal(messages.length, beforeInvite, "Creating an invitation sent an email");
  await page.goto(`${origin}/join#${invitation.token}`);
  await page.getByRole("button", { name: "Crea account", exact: true }).first().click();
  await page.getByLabel("Nome", { exact: true }).fill("Browser Test");
  await page.getByLabel("Email").fill(uiEmail);
  await page.getByLabel("Password").fill(uiPassword);
  const uiSignUpResponse = page.waitForResponse((response) => response.url().endsWith("/api/auth/sign-up/email"));
  await page.getByRole("button", { name: "Crea account", exact: true }).last().click();
  assert.equal((await uiSignUpResponse).status(), 200, "Browser signup failed");
  await page.getByRole("status").getByText("Account creato", { exact: false }).waitFor();
  await page.getByLabel("Email").fill(uiEmail);
  await page.getByLabel("Password").fill(uiPassword);
  await page.getByRole("button", { name: "Accedi per accettare" }).click();
  await page.getByRole("alert").getByText("Verifica la tua email", { exact: false }).waitFor();
  const uiMessage = await waitFor(() => messages.find((item) => item.to === uiEmail), "browser verification email");
  assert.equal((await fetch(uiMessage.url, { redirect: "manual" })).status, 302);
  await page.getByRole("button", { name: "Accedi per accettare" }).click();
  await page.getByRole("heading", { name: "Accetta l’invito" }).waitFor();
  await page.getByRole("button", { name: "Entra nell’organizzazione" }).click();
  await page.waitForURL(`${origin}/dashboard?org=${orgA}`);
  const browserMembership = await database.query(
    'SELECT m.role, m.added_by_user_id FROM app.memberships m JOIN public."user" u ON u.id = m.user_id WHERE m.organization_id = $1 AND u.email = $2',
    [orgA, uiEmail],
  );
  assert.deepEqual(browserMembership.rows, [{ role: "member", added_by_user_id: alice.id }]);

  const publicPort = await freePort();
  const publicOrigin = "https://taskkpilot.example.invalid";
  const localPublicApp = `http://127.0.0.1:${publicPort}`;
  // Redirect only the Resend request inside this test process to the local fixture.
  const preload = `data:text/javascript,${encodeURIComponent(`
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, options) => realFetch(
      input === "https://api.resend.com/emails" ? "http://127.0.0.1:${sinkAddress.port}/resend" : input,
      options,
    );
  `)}`;
  publicApp = spawn(process.execPath, ["--import", preload, nextCli, "start", "-p", String(publicPort), "-H", "127.0.0.1"], {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: appUrl.toString(),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: publicOrigin,
      AUTH_VERIFICATION_MODE: "resend",
      AUTH_VERIFICATION_TTL_SECONDS: "3600",
      RESEND_API_KEY: "test-resend-key-not-real",
      RESEND_FROM_EMAIL: "accesso@example.invalid",
      AUTH_RATE_LIMIT_ENABLED: "true",
      AUTH_PROXY_SECRET: proxySecret,
      AUTH_IP_HASH_KEY: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let publicLog = "";
  publicApp.stderr.on("data", (chunk) => { publicLog += chunk; });
  await waitFor(async () => (await fetch(localPublicApp, { signal: AbortSignal.timeout(1000) })).ok, "Next with public identity origin");
  const forwardHeaders = { "x-forwarded-host": new URL(publicOrigin).host, "x-forwarded-proto": "https" };
  const authPost = (route, body, trusted = true) => fetch(`${localPublicApp}/api/auth/${route}`, {
    method: "POST", headers: {
      ...forwardHeaders, origin: publicOrigin, "content-type": "application/json",
      ...(trusted ? { "x-auth-proxy-secret": proxySecret, "x-auth-client-ip": "203.0.113.31" } : {}),
    },
    body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(10000),
  });
  const publicUser = { name: "Resend Test", email: `public-${randomBytes(5).toString("hex")}@example.invalid`, password: randomBytes(20).toString("base64url") };
  const credentials = { email: publicUser.email, password: publicUser.password };
  assert.equal((await authPost("sign-up/email", publicUser, false)).status, 403);
  const publicSignup = await authPost("sign-up/email", publicUser);
  assert.equal(publicSignup.status, 200);
  assert.equal((await publicSignup.json()).token, null);
  assert.equal(publicSignup.headers.getSetCookie().length, 0);
  const rejected = messages.find((item) => item.transport === "resend");
  assert.equal(rejected?.accepted, false, "Resend failure fixture not reached");
  assert.equal((await authPost("send-verification-email", { email: publicUser.email })).status, 404);
  assert.equal((await authPost("sign-in/email", { ...credentials, password: "incorrect-password" })).status, 401);
  assert.equal(messages.filter((item) => item.transport === "resend").length, 1, "Unprotected request triggered a resend");
  const publicDenied = await authPost("sign-in/email", credentials);
  assert.equal(publicDenied.status, 403);
  assert.equal((await publicDenied.json()).code, "EMAIL_NOT_VERIFIED");
  assert.equal(publicDenied.headers.getSetCookie().length, 0);
  const delivered = messages.find((item) => item.transport === "resend" && item.accepted);
  assert(delivered, "Valid sign-in did not resend the verification after provider failure");
  assert.deepEqual(delivered.to, [publicUser.email]);
  assert.equal(delivered.from, "accesso@example.invalid");
  assert.equal(delivered.authorization, "Bearer test-resend-key-not-real");
  const publicLink = new URL(delivered.text.match(/https:\/\/\S+/)?.[0]);
  assert.equal(publicLink.origin, publicOrigin);
  assert.equal(publicLink.pathname, "/api/auth/verify-email");
  assert(publicLink.searchParams.get("token"));
  const publicVerify = await fetch(`${localPublicApp}${publicLink.pathname}${publicLink.search}`, { headers: forwardHeaders, redirect: "manual" });
  assert.equal(publicVerify.status, 302);
  const publicSignedIn = await authPost("sign-in/email", credentials);
  assert.equal(publicSignedIn.status, 200);
  assert(publicSignedIn.headers.getSetCookie().some((cookie) => cookie.includes("Secure")), "Public sign-in did not set a Secure cookie");
  assert(!/test-resend-key-not-real|private-provider-response/.test(publicLog), "Provider credentials or response leaked into the logs");

  console.log("Email verification passed: local browser flow and public-origin Resend contract, failure recovery, protected resend and secure session");
} finally {
  await browser?.close();
  if (app && app.exitCode === null) {
    app.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => app.once("exit", resolve)), delay(5000)]);
    if (app.exitCode === null) app.kill("SIGKILL");
  }
  if (publicApp && publicApp.exitCode === null && publicApp.signalCode === null) {
    publicApp.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => publicApp.once("exit", resolve)), delay(5000, undefined, { ref: false })]);
    if (publicApp.exitCode === null && publicApp.signalCode === null) publicApp.kill("SIGKILL");
  }
  if (sink) await new Promise((resolve) => sink.close(resolve));
  await database.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
