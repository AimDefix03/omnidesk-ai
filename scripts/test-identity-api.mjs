import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !runtimeDatabaseUrl) throw new Error("MIGRATION_DATABASE_URL and DATABASE_URL are required");

const databaseName = `omnidesk_identity_test_${randomBytes(6).toString("hex")}`;
const testUrl = new URL(databaseUrl);
testUrl.pathname = `/${databaseName}`;
const runtimeTestUrl = new URL(runtimeDatabaseUrl);
runtimeTestUrl.pathname = `/${databaseName}`;
const admin = new pg.Client({ connectionString: databaseUrl });
const testDb = new pg.Client({ connectionString: testUrl.toString() });
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const cwd = fileURLToPath(new URL("..", import.meta.url));
const authProxySecret = randomBytes(32).toString("hex");
const authIpHashKey = randomBytes(32).toString("hex");
let adminConnected = false;
let server;
let misconfiguredServer;
let pilotServer;

function expectStatus(response, status, label) {
  if (response.status !== status) {
    throw new Error(`${label}: expected HTTP ${status}, got ${response.status}`);
  }
}

async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

function startNext(port, env = {}) {
  return spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: runtimeTestUrl.toString(),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      AUTH_VERIFICATION_MODE: "off",
      AUTH_SIGN_UP_ENABLED: "true",
      AUTH_RATE_LIMIT_ENABLED: "true",
      AUTH_PROXY_SECRET: authProxySecret,
      AUTH_IP_HASH_KEY: authIpHashKey,
      ...env,
    },
    stdio: "ignore",
  });
}

async function waitForNext(server, origin) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js server exited before becoming ready");
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // Wait for the server to begin listening.
    }
    await delay(250);
  }
  throw new Error("Next.js server did not become ready");
}

async function stopNext(server) {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exiting = new Promise((resolve) => server.once("exit", resolve));
  server.kill("SIGTERM");
  await Promise.race([exiting, delay(5000, undefined, { ref: false })]);
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await testDb.connect();

  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd,
    env: { ...process.env, DATABASE_URL: testUrl.toString() },
    stdio: "ignore",
  });
  if (migration.error || migration.status !== 0) throw new Error("Could not apply identity migrations");

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  server = startNext(port);
  await waitForNext(server, origin);

  async function api(path, { method = "GET", cookie, organizationId, body, targetOrigin = origin, requestOrigin = targetOrigin, proxySecret = authProxySecret, clientIp = "203.0.113.10", forwardedFor } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (organizationId) headers["x-organization-id"] = organizationId;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && requestOrigin) headers.origin = requestOrigin;
    if (path.startsWith("/api/auth/")) {
      if (proxySecret) headers["x-auth-proxy-secret"] = proxySecret;
      if (clientIp) headers["x-auth-client-ip"] = clientIp;
      if (forwardedFor) headers["x-forwarded-for"] = forwardedFor;
    }
    return fetch(`${targetOrigin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  }

  async function signUp(label) {
    const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
    const password = randomBytes(24).toString("base64url");
    const response = await api("/api/auth/sign-up/email", {
      method: "POST",
      body: { email, password, name: label },
    });
    expectStatus(response, 200, `${label} sign-up`);
    const body = await response.json();
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    if (!cookie || !body.user?.id) throw new Error(`${label} sign-up omitted user or cookie`);
    return { id: body.user.id, cookie, email, password };
  }

  expectStatus(await api("/api/v1/organizations"), 401, "anonymous list");
  const alice = await signUp("alice");
  const bob = await signUp("bob");
  const carol = await signUp("carol");

  expectStatus(await api("/api/v1/organizations", {
    method: "POST", cookie: alice.cookie, body: { name: "Rejected", timeZone: "Europe/Rome" }, requestOrigin: "https://other.invalid",
  }), 403, "cross-origin creation");
  expectStatus(await api("/api/v1/organizations", {
    method: "POST", cookie: alice.cookie, body: { name: "Rejected", timeZone: "Europe/Rome" }, requestOrigin: "",
  }), 403, "missing origin");

  async function createOrg(cookie, name) {
    const response = await api("/api/v1/organizations", {
      method: "POST", cookie, body: { name, timeZone: "Europe/Rome" },
    });
    expectStatus(response, 201, `${name} creation`);
    return (await response.json()).organization;
  }
  const pilotIndex = await readFile(new URL("../ops/pilot-single-organization.sql", import.meta.url), "utf8");
  await testDb.query(pilotIndex);
  const pilotAttempts = await Promise.all(["Tenant A", "Tenant A retry"].map((name) => api("/api/v1/organizations", {
    method: "POST", cookie: alice.cookie, body: { name, timeZone: "Europe/Rome" },
  })));
  pilotAttempts.sort((left, right) => left.status - right.status);
  const [created, rejected] = pilotAttempts;
  expectStatus(created, 201, "first pilot organization");
  expectStatus(rejected, 409, "concurrent pilot organization rejected");
  if ((await rejected.json()).code !== "pilot_organization_limit") throw new Error("Pilot organization error changed");
  const orgA = (await created.json()).organization;
  const pilotCounts = (await testDb.query(`SELECT
    (SELECT count(*)::int FROM app.organizations) AS organizations,
    (SELECT count(*)::int FROM app.memberships) AS memberships`)).rows[0];
  if (pilotCounts.organizations !== 1 || pilotCounts.memberships !== 1) {
    throw new Error("Pilot organization race left inconsistent data");
  }
  const pilotMember = await signUp("pilot-member");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id,
    body: { userId: pilotMember.id, role: "member" },
  }), 201, "owner grants pilot membership");

  const pilotPort = await freePort();
  const pilotOrigin = `http://127.0.0.1:${pilotPort}`;
  const pilotClientIp = "203.0.113.20";
  pilotServer = startNext(pilotPort, { AUTH_SIGN_UP_ENABLED: "false" });
  await waitForNext(pilotServer, pilotOrigin);
  const signInPage = await fetch(`${pilotOrigin}/sign-in`, { signal: AbortSignal.timeout(10000) });
  expectStatus(signInPage, 200, "pilot sign-in page");
  const signInHtml = await signInPage.text();
  if (signInHtml.includes(">Crea account</button>") || !signInHtml.includes("Le registrazioni sono chiuse")) {
    throw new Error("Pilot sign-in did not show that registration is closed");
  }
  const outsideEmail = "outside-pilot@example.invalid";
  const closedSignup = await api("/api/auth/sign-up/email", {
    targetOrigin: pilotOrigin, method: "POST", clientIp: pilotClientIp,
    body: { email: outsideEmail, password: randomBytes(24).toString("base64url"), name: "Outside" },
  });
  expectStatus(closedSignup, 400, "closed pilot signup");
  if ((await closedSignup.json()).code !== "EMAIL_PASSWORD_SIGN_UP_DISABLED" || closedSignup.headers.getSetCookie().length) {
    throw new Error("Closed pilot signup returned an unexpected result");
  }
  if ((await testDb.query('SELECT 1 FROM public."user" WHERE email = $1', [outsideEmail])).rowCount) {
    throw new Error("Closed pilot signup created a user");
  }
  for (const { email, password } of [alice, pilotMember]) {
    const pilotSignin = await api("/api/auth/sign-in/email", {
      targetOrigin: pilotOrigin, method: "POST", clientIp: pilotClientIp,
      body: { email, password },
    });
    expectStatus(pilotSignin, 200, "existing pilot user can sign in");
    const pilotCookie = pilotSignin.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    expectStatus(await api("/api/v1/organizations/current", {
      targetOrigin: pilotOrigin, cookie: pilotCookie, organizationId: orgA.id,
    }), 200, "existing pilot user can access the organization");
  }
  await stopNext(pilotServer);
  const pilotIpHash = createHmac("sha256", authIpHashKey).update(pilotClientIp).digest("hex");
  await testDb.query("DELETE FROM app.auth_ip_limits WHERE ip_hash = $1", [pilotIpHash]);
  await testDb.query("DROP INDEX app.pilot_single_organization");

  const orgB = await createOrg(bob.cookie, "Tenant B");
  try {
    await testDb.query(pilotIndex);
    throw new Error("Pilot index accepted a database with two organizations");
  } catch (error) {
    if (error.code !== "23505") throw error;
  }

  try {
    await testDb.query(
      "INSERT INTO app.memberships (organization_id, user_id, role, added_by_user_id) VALUES ($1, $2, 'member', $3)",
      [orgA.id, carol.id, bob.id],
    );
    throw new Error("Cross-tenant membership provenance was accepted");
  } catch (error) {
    if (error.code !== "23503") throw error;
  }
  expectStatus(await api("/api/v1/organizations", {
    method: "POST", cookie: alice.cookie, body: { name: "Forged", timeZone: "Europe/Rome", organizationId: orgB.id },
  }), 422, "client-supplied tenant rejected");

  const aliceList = await api("/api/v1/organizations", { cookie: alice.cookie });
  expectStatus(aliceList, 200, "Alice organization list");
  const listed = (await aliceList.json()).organizations;
  if (listed.length !== 1 || listed[0].id !== orgA.id) throw new Error("Organization list leaked another tenant");

  expectStatus(await api("/api/v1/organizations/current", { cookie: alice.cookie, organizationId: orgA.id }), 200, "own tenant read");
  const aliceCrossTenant = await api("/api/v1/organizations/current", { cookie: alice.cookie, organizationId: orgB.id });
  expectStatus(aliceCrossTenant, 404, "Alice denied Tenant B");
  const deniedBody = await aliceCrossTenant.json();
  if (deniedBody.code !== "organization_not_found" || !deniedBody.requestId) throw new Error("Cross-tenant error contract is invalid");
  expectStatus(await api("/api/v1/organizations/current", { cookie: bob.cookie, organizationId: orgA.id }), 404, "Bob denied Tenant A");
  expectStatus(await api("/api/v1/organizations/current", { cookie: alice.cookie }), 400, "missing tenant selector");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgB.id, body: { userId: carol.id, role: "admin" },
  }), 404, "cross-tenant member mutation");

  const added = await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { userId: carol.id, role: "member" },
  });
  expectStatus(added, 201, "owner adds member");
  const provenance = await testDb.query(
    "SELECT added_by_user_id FROM app.memberships WHERE organization_id = $1 AND user_id = $2",
    [orgA.id, carol.id],
  );
  if (provenance.rows[0]?.added_by_user_id !== alice.id) throw new Error("Membership provenance is incorrect");
  expectStatus(await api("/api/v1/organizations/current", { cookie: carol.cookie, organizationId: orgA.id }), 200, "member reads tenant");
  expectStatus(await api("/api/v1/organizations/current/memberships", { cookie: carol.cookie, organizationId: orgA.id }), 403, "member denied roster");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: carol.cookie, organizationId: orgA.id, body: { userId: bob.id, role: "admin" },
  }), 403, "member denied role grant");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { userId: carol.id, role: "member" },
  }), 409, "duplicate membership");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { userId: bob.id, role: "owner" },
  }), 422, "owner role grant rejected");

  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { userId: bob.id, role: "admin" },
  }), 201, "owner adds admin");
  expectStatus(await api("/api/v1/organizations/current/memberships", { cookie: bob.cookie, organizationId: orgA.id }), 200, "admin reads roster");
  expectStatus(await api("/api/v1/organizations/current/memberships", {
    method: "POST", cookie: bob.cookie, organizationId: orgA.id, body: { userId: alice.id, role: "member" },
  }), 403, "admin denied role grant");

  await testDb.query("DELETE FROM app.memberships WHERE organization_id = $1 AND user_id = $2", [orgA.id, carol.id]);
  expectStatus(await api("/api/v1/organizations/current", { cookie: carol.cookie, organizationId: orgA.id }), 404, "revoked membership denied");

  const authPath = "/api/auth/sign-in/email";
  const badPassword = { email: alice.email, password: "wrong-password" };
  const missingProxy = await api(authPath, { method: "POST", body: badPassword, proxySecret: "" });
  expectStatus(missingProxy, 403, "missing trusted proxy");
  if ((await missingProxy.json()).code !== "untrusted_auth_proxy") throw new Error("Missing proxy error code changed");
  expectStatus(await api(authPath, { method: "POST", body: badPassword, proxySecret: "invalid" }), 403, "spoofed proxy secret");
  expectStatus(await api(authPath, { method: "POST", body: badPassword, clientIp: "not-an-ip" }), 403, "invalid trusted IP");
  const invalidIpCount = await testDb.query("SELECT count(*)::int AS count FROM app.auth_ip_limits WHERE action = 'sign-in'");
  if (invalidIpCount.rows[0].count !== 0) throw new Error("Untrusted auth request consumed quota");

  const signupHash = (await testDb.query("SELECT ip_hash FROM app.auth_ip_limits WHERE action = 'sign-up'" )).rows[0]?.ip_hash;
  if (!signupHash || signupHash === "203.0.113.10") throw new Error("Sign-up counter did not hash client IP");
  await testDb.query("UPDATE app.auth_ip_limits SET attempt_count = 9 WHERE ip_hash = $1 AND action = 'sign-up'", [signupHash]);
  const signupRace = await Promise.all([
    api("/api/auth/sign-up/email", { method: "POST", body: { name: "invalid" } }),
    api("/api/auth/sign-up/email", { method: "POST", body: { name: "invalid" } }),
  ]);
  if (signupRace.filter((response) => response.status === 429).length !== 1 || signupRace.filter((response) => response.status !== 429).length !== 1) throw new Error("Concurrent sign-ups bypassed IP limit");
  const blockedSignup = await api("/api/auth/sign-up/email", { method: "POST", body: { name: "blocked" }, forwardedFor: "198.51.100.99" });
  expectStatus(blockedSignup, 429, "spoofed forwarding header bypassed sign-up limit");
  if ((await blockedSignup.json()).code !== "auth_ip_rate_limited") throw new Error("Sign-up limit error code changed");
  const otherIpSignup = await api("/api/auth/sign-up/email", { method: "POST", body: { name: "invalid" }, clientIp: "203.0.113.11" });
  if (otherIpSignup.status === 429) throw new Error("Sign-up quota leaked across client IPs");

  await testDb.query("UPDATE app.auth_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE ip_hash = $1 AND action = 'sign-up'", [signupHash]);
  const afterReset = await api("/api/auth/sign-up/email", { method: "POST", body: { name: "invalid" } });
  if (afterReset.status === 429) throw new Error("Sign-up window did not reset");
  const resetCount = await testDb.query("SELECT attempt_count FROM app.auth_ip_limits WHERE ip_hash = $1 AND action = 'sign-up'", [signupHash]);
  if (resetCount.rows[0]?.attempt_count !== 1) throw new Error("Sign-up reset count is incorrect");

  const beforeIpv6 = (await testDb.query("SELECT count(*)::int AS count FROM app.auth_ip_limits WHERE action = 'sign-in'")).rows[0].count;
  for (const clientIp of ["2001:0db8:0:0:0:0:0:1", "2001:db8::1"]) {
    const response = await api(authPath, { method: "POST", body: badPassword, clientIp });
    if (response.status === 403 || response.status === 429) throw new Error("Canonical IPv6 sign-in was denied");
  }
  const ipv6Rows = await testDb.query("SELECT attempt_count FROM app.auth_ip_limits WHERE action = 'sign-in'");
  if (ipv6Rows.rowCount !== beforeIpv6 + 1 || !ipv6Rows.rows.some((row) => row.attempt_count === 2)) throw new Error("Equivalent IPv6 addresses did not share a counter");

  await testDb.query("INSERT INTO app.auth_ip_limits (ip_hash, action, attempt_count) VALUES ($1, 'sign-in', 19)", [signupHash]);
  const signinRace = await Promise.all([
    api(authPath, { method: "POST", body: badPassword }),
    api(authPath, { method: "POST", body: badPassword }),
  ]);
  if (signinRace.filter((response) => response.status === 429).length !== 1 || signinRace.filter((response) => response.status !== 429).length !== 1) throw new Error("Concurrent sign-ins bypassed IP limit");
  const blockedSignin = await api(authPath, { method: "POST", body: { email: alice.email, password: alice.password } });
  expectStatus(blockedSignin, 429, "sign-in attempt limit");
  const encodedSignin = await api("/api/auth/sign%2Din/email", { method: "POST", body: { email: alice.email, password: alice.password } });
  if (encodedSignin.status !== 429 && encodedSignin.status !== 404) throw new Error(`Encoded sign-in path bypassed guard: ${encodedSignin.status}`);
  await testDb.query("UPDATE app.auth_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '16 minutes' WHERE ip_hash = $1 AND action = 'sign-in'", [signupHash]);
  expectStatus(await api(authPath, { method: "POST", body: { email: alice.email, password: alice.password } }), 200, "sign-in after window reset");
  await testDb.query("UPDATE app.auth_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours' WHERE ip_hash = $1", [signupHash]);
  const pruned = spawnSync(process.execPath, [fileURLToPath(new URL("prune-auth-ip-limits.mjs", import.meta.url))], {
    cwd, env: { ...process.env, DATABASE_URL: runtimeTestUrl.toString() }, stdio: "pipe",
  });
  if (pruned.status !== 0 || (await testDb.query("SELECT 1 FROM app.auth_ip_limits WHERE ip_hash = $1", [signupHash])).rows.length) throw new Error(`Auth IP pruning failed: ${pruned.stderr?.toString()}`);

  const unconfiguredPort = await freePort();
  const unconfiguredOrigin = `http://127.0.0.1:${unconfiguredPort}`;
  misconfiguredServer = startNext(unconfiguredPort, { AUTH_PROXY_SECRET: "" });
  await waitForNext(misconfiguredServer, unconfiguredOrigin);
  const unconfigured = await fetch(`${unconfiguredOrigin}${authPath}`, {
    method: "POST", headers: { origin: unconfiguredOrigin, "content-type": "application/json" },
    body: JSON.stringify(badPassword),
  });
  expectStatus(unconfigured, 503, "missing auth guard configuration");
  if ((await unconfigured.json()).code !== "auth_ip_guard_unconfigured") throw new Error("Unconfigured auth guard error changed");

  console.log("Identity HTTP integration: private pilot, tenant/role/origin deny, revocation and trusted auth IP limits passed");
} finally {
  await Promise.all([stopNext(pilotServer), stopNext(misconfiguredServer), stopNext(server)]);
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
