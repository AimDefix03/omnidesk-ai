import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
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
  const join = await fetch(`${pilotOrigin}/join`, { signal: AbortSignal.timeout(10000) });
  expectStatus(join, 200, "pilot invitations landing");
  const joinHtml = await join.text();
  if (joinHtml.includes(">Crea account</button>") || !joinHtml.includes("Le registrazioni sono chiuse")) {
    throw new Error("The invitation page bypassed the closed pilot registration setting");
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

  const invitationsPath = "/api/v1/organizations/current/invitations";
  const acceptPath = "/api/v1/organizations/invitations/accept";
  const issue = (email, role = "member") => api(invitationsPath, {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { email, role },
  });
  const accept = (token, cookie, options = {}) => api(acceptPath, {
    method: "POST", cookie, body: { token }, ...options,
  });
  const revoke = (id, cookie, organizationId) => api(`${invitationsPath}/${id}`, { method: "DELETE", cookie, organizationId });
  expectStatus(await api(invitationsPath, { cookie: bob.cookie, organizationId: orgA.id }), 403, "admin denied private invitations");
  expectStatus(await api(invitationsPath, { cookie: alice.cookie, organizationId: orgB.id }), 404, "cross-tenant invitations denied");
  expectStatus(await api(invitationsPath, {
    method: "POST", cookie: pilotMember.cookie, organizationId: orgA.id, body: { email: carol.email, role: "member" },
  }), 403, "member denied invitation issue");
  expectStatus(await api(invitationsPath, {
    method: "POST", cookie: bob.cookie, organizationId: orgA.id, body: { email: carol.email, role: "member" },
  }), 403, "admin denied invitation issue");
  expectStatus(await issue(carol.email, "owner"), 422, "owner role invitation denied");
  const concurrent = await Promise.all([issue(carol.email.toUpperCase(), "admin"), issue(carol.email, "admin")]);
  concurrent.sort((left, right) => left.status - right.status);
  expectStatus(concurrent[0], 201, "one normalized invitation created");
  expectStatus(concurrent[1], 409, "concurrent duplicate invitation denied");
  const { invitation } = await concurrent[0].json();
  const storedInvite = (await testDb.query("SELECT recipient_email, token_hash FROM app.team_invitations WHERE id = $1", [invitation.id])).rows[0];
  if (storedInvite.recipient_email !== carol.email || storedInvite.token_hash !== createHash("sha256").update(invitation.token).digest("hex")) {
    throw new Error("Invitation recipient or stored hash is incorrect");
  }
  const ownerList = await api(invitationsPath, { cookie: alice.cookie, organizationId: orgA.id });
  expectStatus(ownerList, 200, "owner invitation list");
  const listedInvitations = (await ownerList.json()).invitations;
  if (listedInvitations.length !== 1 || listedInvitations[0].status !== "pending" ||
    Object.keys(listedInvitations[0]).sort().join(",") !== "email,expiresAt,id,role,status") {
    throw new Error("Invitation list returned unexpected data");
  }
  expectStatus(await accept(invitation.token), 401, "anonymous invitation acceptance denied");
  expectStatus(await accept(invitation.token, bob.cookie), 404, "invitation denied for wrong account");
  const unverified = await accept(invitation.token, carol.cookie);
  expectStatus(unverified, 403, "unverified recipient denied");
  if ((await unverified.json()).code !== "invitation_email_unverified") throw new Error("Unexpected verification gate");
  await testDb.query('UPDATE public."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])', [[carol.id, pilotMember.id]]);
  expectStatus(await accept(invitation.token, carol.cookie, { requestOrigin: "https://other.invalid" }), 403, "cross-origin acceptance denied");
  for (const response of await Promise.all([accept(invitation.token, carol.cookie, { organizationId: orgB.id }), accept(invitation.token, carol.cookie)])) {
    expectStatus(response, 200, "verified recipient and retry");
    if ((await response.json()).organizationId !== orgA.id) throw new Error("Invite used a client-supplied organization");
  }
  const acceptedMemberships = await testDb.query("SELECT role, added_by_user_id FROM app.memberships WHERE organization_id = $1 AND user_id = $2",
    [orgA.id, carol.id]);
  if (acceptedMemberships.rowCount !== 1 || acceptedMemberships.rows[0].role !== "admin" || acceptedMemberships.rows[0].added_by_user_id !== alice.id) {
    throw new Error("Concurrent acceptance created an incorrect membership");
  }
  expectStatus(await revoke(invitation.id, alice.cookie, orgA.id), 404, "accepted invitation cannot be revoked");
  await testDb.query("DELETE FROM app.memberships WHERE organization_id = $1 AND user_id = $2", [orgA.id, carol.id]);
  expectStatus(await accept(invitation.token, carol.cookie), 404, "used link did not restore removed membership");

  const revokeCandidate = await issue(pilotMember.email, "admin");
  expectStatus(revokeCandidate, 201, "invitation for revocation");
  const revoked = (await revokeCandidate.json()).invitation;
  expectStatus(await revoke(revoked.id, bob.cookie, orgB.id), 404, "cross-tenant invitation cannot be revoked");
  expectStatus(await revoke(revoked.id, alice.cookie, orgA.id), 200, "owner revokes invitation");
  expectStatus(await accept(revoked.token, pilotMember.cookie), 404, "revoked invitation denied");
  const expiryCandidate = await issue(pilotMember.email, "admin");
  expectStatus(expiryCandidate, 201, "invitation for expiration test");
  const expired = (await expiryCandidate.json()).invitation;
  await testDb.query("UPDATE app.team_invitations SET expires_at = statement_timestamp() - INTERVAL '1 second' WHERE id = $1", [expired.id]);
  expectStatus(await accept(expired.token, pilotMember.cookie), 404, "expired invitation denied");
  const replacement = await issue(pilotMember.email, "admin");
  expectStatus(replacement, 201, "owner reissues expired invitation");
  expectStatus(await accept((await replacement.json()).invitation.token, pilotMember.cookie), 200, "existing member receives workspace link");
  const pilotRole = await api("/api/v1/organizations/current", { cookie: pilotMember.cookie, organizationId: orgA.id });
  expectStatus(pilotRole, 200, "existing member retains workspace access");
  if ((await pilotRole.json()).organization.role !== "member") throw new Error("Invitation changed an existing membership role");

  const racingInvite = await issue(carol.email);
  expectStatus(racingInvite, 201, "invitation for acceptance/revocation race");
  const racing = (await racingInvite.json()).invitation;
  const [raceAccept, raceRevoke] = await Promise.all([accept(racing.token, carol.cookie), revoke(racing.id, alice.cookie, orgA.id)]);
  if ([raceAccept.status, raceRevoke.status].sort().join(",") !== "200,404") {
    throw new Error("Concurrent accept and revoke did not produce one decision");
  }
  expectStatus(await api("/api/v1/organizations/current", { cookie: carol.cookie, organizationId: orgA.id }),
    raceAccept.status === 200 ? 200 : 404, "membership reflects the invitation race outcome");

  await testDb.query(
    `INSERT INTO app.team_invitations (organization_id, token_hash, recipient_email, role, created_by_user_id, expires_at)
      SELECT $1, repeat(md5('test-pagination-' || n::text), 2), 'batch-' || n::text || '@example.invalid',
        'member', $2, statement_timestamp() + INTERVAL '1 day' FROM generate_series(1, 31) n`,
    [orgA.id, alice.id],
  );
  const listPage = (page) => api(`${invitationsPath}?page=${page}`, { cookie: alice.cookie, organizationId: orgA.id });
  expectStatus(await listPage(0), 400, "invalid invitation page");
  const [firstPage, secondPage] = await Promise.all([listPage(1), listPage(2)]);
  expectStatus(firstPage, 200, "first invitation page");
  expectStatus(secondPage, 200, "second invitation page");
  const [firstList, secondList] = await Promise.all([firstPage.json(), secondPage.json()]);
  const allIds = new Set([...firstList.invitations, ...secondList.invitations].map((item) => item.id));
  if (!firstList.hasMore || firstList.invitations.length !== 30 || secondList.hasMore ||
    allIds.size !== firstList.invitations.length + secondList.invitations.length || !allIds.has(invitation.id)) {
    throw new Error("Invitation pagination omitted or duplicated data");
  }

  const settingsPath = "/api/v1/organizations/current/settings";
  const settings = (cookie = alice.cookie, organizationId = orgA.id) => api(settingsPath, { cookie, organizationId });
  const saveSettings = (body, options = {}) => api(settingsPath, {
    method: "PATCH", cookie: alice.cookie, organizationId: orgA.id, body, ...options,
  });
  expectStatus(await api(settingsPath), 401, "anonymous settings denied");
  expectStatus(await settings(alice.cookie, orgB.id), 404, "other organization settings denied");
  expectStatus(await settings(pilotMember.cookie), 403, "member denied settings page data");
  expectStatus(await settings(bob.cookie), 200, "admin can read workspace settings");
  const initialResponse = await settings();
  expectStatus(initialResponse, 200, "owner reads workspace settings");
  const initial = (await initialResponse.json()).settings;
  if (initial.version !== 1 || initial.timeZoneLocked || initial.enabledModules.join(",") !== "booking,inventory,knowledge,assistant") {
    throw new Error("New workspace had unexpected settings");
  }
  const changed = { name: " Tenant A aggiornato ", timeZone: "america/new_york", expectedVersion: initial.version };
  expectStatus(await saveSettings(changed, { cookie: bob.cookie }), 403, "admin denied workspace update");
  expectStatus(await saveSettings(changed, { cookie: pilotMember.cookie }), 403, "member denied workspace update");
  expectStatus(await saveSettings(changed, { organizationId: orgB.id }), 404, "cross-tenant workspace update denied");
  expectStatus(await saveSettings(changed, { requestOrigin: "https://other.invalid" }), 403, "cross-origin workspace update denied");
  expectStatus(await saveSettings({ ...changed, organizationId: orgB.id }), 422, "client organization in settings rejected");
  expectStatus(await saveSettings({ ...changed, timeZone: "+01:00" }), 422, "offset rejected as a workspace time zone");
  expectStatus(await saveSettings({ ...changed, timeZone: "Mars/Example" }), 422, "unknown time zone rejected");
  expectStatus(await saveSettings({ ...changed, name: "Invalid\nName" }), 422, "control characters in a new name rejected");
  const saved = await saveSettings(changed);
  expectStatus(saved, 200, "owner updates workspace name and time zone");
  const updated = (await saved.json()).settings;
  if (updated.name !== changed.name.trim() || updated.timeZone !== "America/New_York" ||
    updated.version !== initial.version + 1 || updated.timeZoneLocked) throw new Error("Workspace update did not round-trip");
  const replay = await saveSettings(changed);
  expectStatus(replay, 200, "same workspace update can be replayed");
  if ((await replay.json()).settings.version !== updated.version) throw new Error("Replay bumped the settings version");
  const stale = await saveSettings({ ...changed, name: "Stale tab" });
  expectStatus(stale, 409, "stale workspace update denied");
  if ((await stale.json()).code !== "workspace_settings_conflict") throw new Error("Incorrect stale workspace conflict");
  const sibling = await settings(bob.cookie, orgB.id);
  expectStatus(sibling, 200, "other workspace is readable by its owner");
  if ((await sibling.json()).settings.timeZone !== "Europe/Rome") throw new Error("Workspace update crossed tenants");

  const historical = await createOrg(bob.cookie, "Nome\nstorico");
  const historicalUpdate = await saveSettings({ name: historical.name, timeZone: "Europe/Paris", expectedVersion: 1 },
    { cookie: bob.cookie, organizationId: historical.id });
  expectStatus(historicalUpdate, 200, "unchanged legacy names do not prevent a time-zone update");
  if ((await historicalUpdate.json()).settings.name !== historical.name) throw new Error("Historical workspace name was rewritten");

  await testDb.query("BEGIN");
  let collidingUpdate;
  try {
    await testDb.query(
      "INSERT INTO app.services (organization_id, name, duration_minutes, price_cents, created_by_user_id) VALUES ($1, 'First service', 30, 1000, $2)",
      [orgA.id, alice.id],
    );
    collidingUpdate = saveSettings({ name: "Attempt during setup", timeZone: "Europe/Rome", expectedVersion: updated.version });
    let waiting = false;
    for (let attempt = 0; attempt < 70 && !waiting; attempt += 1) {
      await testDb.query("SELECT pg_stat_clear_snapshot()");
      const { rows: [state] } = await testDb.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
          AND query LIKE '%FOR UPDATE OF o FOR SHARE OF m%'
      ) AS waiting`);
      waiting = state.waiting;
      if (!waiting) await delay(25);
    }
    if (!waiting) throw new Error("Workspace update did not wait for concurrent catalog setup");
  } finally {
    await testDb.query("COMMIT");
  }
  const lockedUpdate = await collidingUpdate;
  expectStatus(lockedUpdate, 409, "initial booking setup locked time zone");
  if ((await lockedUpdate.json()).code !== "workspace_time_zone_locked") throw new Error("Incorrect booking time-zone conflict");
  const current = (await (await settings()).json()).settings;
  if (!current.timeZoneLocked || current.name !== updated.name || current.timeZone !== updated.timeZone ||
    current.version !== updated.version) throw new Error("Rejected time-zone change partially updated workspace settings");
  const rename = await saveSettings({ name: "Nome dopo Booking", timeZone: updated.timeZone, expectedVersion: updated.version });
  expectStatus(rename, 200, "owner can still rename a booking workspace");
  const renamed = (await rename.json()).settings;
  if (renamed.name !== "Nome dopo Booking" || renamed.enabledModules.length !== 4) throw new Error("Workspace rename did not persist safely");

  const toggles = { name: renamed.name, timeZone: renamed.timeZone, expectedVersion: renamed.version, enabledModules: [] };
  expectStatus(await saveSettings(toggles, { cookie: bob.cookie }), 403, "admin cannot disable workspace modules");
  expectStatus(await saveSettings(toggles, { organizationId: orgB.id }), 404, "cross-tenant module settings denied");
  expectStatus(await saveSettings({ ...toggles, enabledModules: ["unknown"] }), 422, "unknown module denied");
  expectStatus(await saveSettings({ ...toggles, enabledModules: ["booking", "booking"] }), 422, "duplicate module denied");
  const disabled = await saveSettings(toggles);
  expectStatus(disabled, 200, "owner paused all modules");
  const off = (await disabled.json()).settings;
  if (off.enabledModules.length !== 0 || off.version !== renamed.version + 1 || !off.timeZoneLocked) {
    throw new Error("Module pause changed workspace invariants");
  }
  for (const path of ["/api/v1/booking/catalog", "/api/v1/inventory/products", "/api/v1/knowledge", "/api/v1/ai/help/mine",
    `/api/v1/inventory/export?org=${orgA.id}`]) {
    const response = await api(path, { cookie: alice.cookie, organizationId: orgA.id });
    expectStatus(response, 403, "disabled module data blocked");
    if ((await response.json()).code !== "workspace_module_disabled") throw new Error("Disabled module error changed");
  }
  const blockedCreate = await api("/api/v1/booking/services", {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id,
    body: { name: "Should remain absent", durationMinutes: 30, priceCents: 1000 },
  });
  expectStatus(blockedCreate, 403, "disabled booking write blocked");
  expectStatus(await api("/api/v1/booking/catalog", { cookie: bob.cookie, organizationId: orgB.id }), 200, "other tenant kept booking");
  expectStatus(await api("/api/v1/booking/catalog", { cookie: bob.cookie, organizationId: historical.id }), 200, "new workspace kept booking");
  const on = await saveSettings({ ...toggles, expectedVersion: off.version, enabledModules: ["booking"] });
  expectStatus(on, 200, "booking was reactivated");
  const catalog = await api("/api/v1/booking/catalog", { cookie: alice.cookie, organizationId: orgA.id });
  expectStatus(catalog, 200, "reactivated module returned its data");
  if ((await catalog.json()).services.map((service) => service.name).join(",") !== "First service") {
    throw new Error("Pause or reactivation changed the catalog");
  }

  const membersPath = "/api/v1/organizations/current/memberships";
  const changeAccess = (userId, body, options = {}) => api(`${membersPath}/${userId}`, {
    method: "PATCH", cookie: alice.cookie, organizationId: orgA.id, body, ...options,
  });
  const demote = { action: "change_role", role: "member", expectedVersion: 1 };
  expectStatus(await changeAccess(bob.id, demote, { cookie: "" }), 401, "anonymous role change denied");
  expectStatus(await changeAccess(bob.id, demote, { requestOrigin: "https://other.invalid" }), 403, "cross-origin role change denied");
  expectStatus(await changeAccess(bob.id, demote, { cookie: bob.cookie }), 403, "admin role change denied");
  expectStatus(await changeAccess(bob.id, demote, { cookie: pilotMember.cookie }), 403, "member role change denied");
  expectStatus(await changeAccess(bob.id, demote, { cookie: bob.cookie, organizationId: orgB.id }), 403, "owner role protected");
  expectStatus(await changeAccess(pilotMember.id, demote, { cookie: bob.cookie, organizationId: orgB.id }), 404, "foreign member cannot be changed");
  expectStatus(await changeAccess(bob.id, { ...demote, role: "owner" }), 422, "owner role cannot be granted");

  await testDb.query('UPDATE public."user" SET "emailVerified" = true WHERE id = $1', [bob.id]);
  const previouslyIssued = await issue(bob.email, "admin");
  expectStatus(previouslyIssued, 201, "invitation issued before revocation");
  const oldInvite = (await previouslyIssued.json()).invitation;
  const demoted = await changeAccess(bob.id, demote);
  expectStatus(demoted, 200, "owner demotes admin");
  const afterDemotion = (await demoted.json()).membership;
  if (afterDemotion.role !== "member" || !afterDemotion.active || afterDemotion.version !== 2) throw new Error("Incorrect demotion result");
  expectStatus(await api(membersPath, { cookie: bob.cookie, organizationId: orgA.id }), 403, "existing session lost roster privileges");
  expectStatus(await api("/api/v1/booking/catalog", { cookie: bob.cookie, organizationId: orgA.id }), 200, "demoted member kept ordinary access");
  expectStatus(await changeAccess(bob.id, { ...demote, role: "admin" }), 409, "stale role change denied");

  const revokeAccess = { action: "revoke", expectedVersion: 2 };
  for (const label of ["owner revokes membership", "revocation retry"]) {
    const response = await changeAccess(bob.id, revokeAccess);
    expectStatus(response, 200, label);
    const { membership } = await response.json();
    if (membership.active || membership.version !== 3) throw new Error("Revocation changed unexpectedly");
  }
  const storedRevocation = (await testDb.query("SELECT revoked_at FROM app.team_invitations WHERE organization_id = $1 AND id = $2",
    [orgA.id, oldInvite.id])).rows[0];
  if (!storedRevocation?.revoked_at) throw new Error("An old invite was left active after revocation");
  expectStatus(await changeAccess(bob.id, { ...demote, expectedVersion: 3 }), 409, "role change cannot restore revoked membership");
  expectStatus(await api(membersPath, {
    method: "POST", cookie: alice.cookie, organizationId: orgA.id, body: { userId: bob.id, role: "admin" },
  }), 409, "direct add cannot restore revoked membership");
  const workspaces = await api("/api/v1/organizations", { cookie: bob.cookie });
  expectStatus(workspaces, 200, "existing session still lists its other workspaces");
  const ids = (await workspaces.json()).organizations.map(({ id }) => id);
  if (ids.includes(orgA.id) || !ids.includes(orgB.id)) throw new Error("Revocation leaked the old workspace or affected another tenant");
  for (const path of ["/api/v1/organizations/current", "/api/v1/booking/catalog", "/api/v1/knowledge", "/api/v1/ai/help/mine",
    `/api/v1/inventory/export?org=${orgA.id}`]) {
    const denied = await api(path, { cookie: bob.cookie, organizationId: orgA.id });
    expectStatus(denied, 404, "existing session denied access to revoked workspace data");
    const body = await denied.json();
    if (body.code !== "organization_not_found" || !denied.headers.get("cache-control")?.includes("no-store") ||
      JSON.stringify(body).includes(orgA.id)) throw new Error("Revoked workspace response leaked data or could be cached");
  }
  expectStatus(await api("/api/v1/booking/catalog", { cookie: bob.cookie, organizationId: orgB.id }), 200, "other workspace unaffected");
  expectStatus(await accept(oldInvite.token, bob.cookie), 404, "pending invitation predating revocation denied");
  const fresh = await issue(bob.email);
  expectStatus(fresh, 201, "owner can issue fresh invitation");
  expectStatus(await accept((await fresh.json()).invitation.token, bob.cookie), 200, "verified account accepts fresh invitation");
  expectStatus(await accept(oldInvite.token, bob.cookie), 404, "old invitation remains revoked after rejoining");
  expectStatus(await changeAccess(bob.id, revokeAccess), 409, "stale revocation cannot remove newly restored membership");
  const restored = (await testDb.query(`SELECT role, revoked_at, access_version, added_by_user_id FROM app.memberships
    WHERE organization_id = $1 AND user_id = $2`, [orgA.id, bob.id])).rows[0];
  if (restored.role !== "member" || restored.revoked_at !== null || restored.access_version !== 4 ||
    restored.added_by_user_id !== alice.id) throw new Error("Rejoining changed historical provenance or restored the old role");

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

  console.log("Identity HTTP integration: private pilot, team invitations, workspace settings, tenant/role/origin denials and trusted auth IP limits passed");
} finally {
  await Promise.all([stopNext(pilotServer), stopNext(misconfiguredServer), stopNext(server)]);
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
