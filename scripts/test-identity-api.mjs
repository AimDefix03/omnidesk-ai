import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
let adminConnected = false;
let server;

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
  server = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: runtimeTestUrl.toString(),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: origin,
    },
    stdio: "ignore",
  });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js server exited before becoming ready");
    try {
      const response = await fetch(origin, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Wait for the server to begin listening.
    }
    await delay(250);
  }
  if (!ready) throw new Error("Next.js server did not become ready");

  async function api(path, { method = "GET", cookie, organizationId, body, requestOrigin = origin } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (organizationId) headers["x-organization-id"] = organizationId;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && requestOrigin) headers.origin = requestOrigin;
    return fetch(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  }

  async function signUp(label) {
    const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
    const response = await api("/api/auth/sign-up/email", {
      method: "POST",
      body: { email, password: randomBytes(24).toString("base64url"), name: label },
    });
    expectStatus(response, 200, `${label} sign-up`);
    const body = await response.json();
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    if (!cookie || !body.user?.id) throw new Error(`${label} sign-up omitted user or cookie`);
    return { id: body.user.id, cookie };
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
  const orgA = await createOrg(alice.cookie, "Tenant A");
  const orgB = await createOrg(bob.cookie, "Tenant B");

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

  console.log("Identity HTTP integration: two-tenant allow/deny, roles, origin and revocation passed");
} finally {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(5000)]);
  }
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
