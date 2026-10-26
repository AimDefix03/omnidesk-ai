import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (!process.env.MIGRATION_DATABASE_URL || !process.env.DATABASE_URL) throw new Error("Database URLs are required");
const name = `omnidesk_booking_test_${randomBytes(6).toString("hex")}`;
const adminUrl = process.env.MIGRATION_DATABASE_URL;
const isolatedAdminUrl = new URL(adminUrl);
isolatedAdminUrl.pathname = `/${name}`;
const isolatedRuntimeUrl = new URL(process.env.DATABASE_URL);
isolatedRuntimeUrl.pathname = `/${name}`;
const admin = new pg.Client({ connectionString: adminUrl });
const runtimeDb = new pg.Client({ connectionString: isolatedRuntimeUrl.toString() });
const cwd = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
let connected = false;
let server;

function assert(condition, message) { if (!condition) throw new Error(message); }
async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert(address && typeof address !== "string", "Could not allocate port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

try {
  await admin.connect();
  connected = true;
  await admin.query(`CREATE DATABASE "${name}"`);
  await runtimeDb.connect();
  const migrated = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd, env: { ...process.env, DATABASE_URL: isolatedAdminUrl.toString() }, stdio: "ignore",
  });
  assert(!migrated.error && migrated.status === 0, "Migrations failed");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: origin }, stdio: "ignore",
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js exited");
    try { if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch { /* Starting. */ }
    await delay(250);
  }
  assert(ready, "Next.js did not become ready");
  const api = (path, { method = "GET", cookie, org, body } = {}) => fetch(`${origin}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(org ? { "x-organization-id": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(method === "GET" ? {} : { origin }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  async function signUp(name) {
    const response = await api("/api/auth/sign-up/email", { method: "POST", body: { name, email: `${name}-${randomBytes(5).toString("hex")}@example.invalid`, password: randomBytes(20).toString("base64url") } });
    assert(response.status === 200, `${name} sign-up failed: ${response.status}`);
    return { id: (await response.json()).user.id, cookie: response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ") };
  }
  async function createOrg(cookie, name) {
    const response = await api("/api/v1/organizations", { method: "POST", cookie, body: { name, timeZone: "Europe/Rome" } });
    assert(response.status === 201, "Organization creation failed");
    return (await response.json()).organization.id;
  }
  const alice = await signUp("alice");
  const bob = await signUp("bob");
  const carol = await signUp("carol");
  const orgA = await createOrg(alice.cookie, "Booking A");
  const orgB = await createOrg(bob.cookie, "Booking B");
  const catalogPath = "/api/v1/booking/catalog";
  assert((await api(catalogPath, { org: orgA })).status === 401, "Anonymous catalog read allowed");
  assert((await api(catalogPath, { cookie: bob.cookie, org: orgA })).status === 404, "Cross-tenant catalog read allowed");
  assert((await api("/api/v1/booking/services", { method: "POST", cookie: bob.cookie, org: orgA, body: { name: "Wrong", durationMinutes: 30, priceCents: 1000 } })).status === 404, "Cross-tenant service create allowed");
  assert((await api("/api/v1/booking/staff", { method: "POST", cookie: bob.cookie, org: orgA, body: { displayName: "Wrong" } })).status === 404, "Cross-tenant staff create allowed");
  const memberResponse = await api("/api/v1/organizations/current/memberships", { method: "POST", cookie: alice.cookie, org: orgA, body: { userId: carol.id, role: "member" } });
  assert(memberResponse.status === 201, "Member setup failed");
  assert((await api("/api/v1/booking/services", { method: "POST", cookie: carol.cookie, org: orgA, body: { name: "Wrong", durationMinutes: 30, priceCents: 1000 } })).status === 403, "Member created service");
  assert((await api("/api/v1/booking/staff", { method: "POST", cookie: carol.cookie, org: orgA, body: { displayName: "Wrong" } })).status === 403, "Member created staff");
  const serviceResponse = await api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: orgA, body: { name: "Taglio", durationMinutes: 30, priceCents: 2500 } });
  assert(serviceResponse.status === 201, "Service creation failed");
  const service = (await serviceResponse.json()).service;
  assert(service.priceCents === 2500 && service.durationMinutes === 30, "Service values changed");
  const staffResponse = await api("/api/v1/booking/staff", { method: "POST", cookie: alice.cookie, org: orgA, body: { displayName: "Giulia" } });
  assert(staffResponse.status === 201, "Staff creation failed");
  const staff = (await staffResponse.json()).staff;
  const otherServiceResponse = await api("/api/v1/booking/services", { method: "POST", cookie: bob.cookie, org: orgB, body: { name: "Other", durationMinutes: 20, priceCents: 1500 } });
  const otherService = (await otherServiceResponse.json()).service;
  const assignmentPath = `/api/v1/booking/staff/${staff.id}/services`;
  assert((await api(assignmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { serviceId: otherService.id } })).status === 404, "Cross-tenant service linked to staff");
  assert((await api(assignmentPath, { method: "POST", cookie: carol.cookie, org: orgA, body: { serviceId: service.id } })).status === 403, "Member assigned service");
  assert((await api(assignmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { serviceId: service.id } })).status === 201, "Assignment failed");
  const hoursPath = `/api/v1/booking/staff/${staff.id}/hours`;
  const hourInput = { weekday: 0, startMinute: 540, endMinute: 720 };
  const firstHour = await api(hoursPath, { method: "POST", cookie: alice.cookie, org: orgA, body: hourInput });
  assert(firstHour.status === 201, "Weekly hours creation failed");
  const hour = (await firstHour.json()).hours;
  const conflict = await api(hoursPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { weekday: 0, startMinute: 660, endMinute: 780 } });
  assert(conflict.status === 409 && (await conflict.json()).code === "hours_overlap", "Overlapping hours accepted");
  assert((await api(hoursPath, { method: "POST", cookie: carol.cookie, org: orgA, body: hourInput })).status === 403, "Member added hours");
  assert((await api(hoursPath, { method: "POST", cookie: bob.cookie, org: orgB, body: hourInput })).status === 404, "Cross-tenant hours added");
  assert((await api(hoursPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { weekday: 0, startMinute: 720, endMinute: 840 } })).status === 201, "Adjacent hours incorrectly rejected");
  const simultaneous = await Promise.all([1, 2].map(() => api(hoursPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { weekday: 1, startMinute: 540, endMinute: 720 } })));
  assert(simultaneous.map((item) => item.status).sort().join(",") === "201,409", "Concurrent overlapping hours both succeeded");
  const catalog = await api(catalogPath, { cookie: carol.cookie, org: orgA });
  assert(catalog.status === 200, "Member catalog read failed");
  const data = await catalog.json();
  assert(data.services.length === 1 && data.staff.length === 1 && data.assignments.length === 1 && data.hours.length === 3, "Catalog contents incorrect");
  assert((await api(catalogPath, { cookie: bob.cookie, org: orgB }).then((response) => response.json())).staff.length === 0, "Other tenant saw staff");
  const removePath = `${hoursPath}/${hour.id}`;
  assert((await api(removePath, { method: "DELETE", cookie: carol.cookie, org: orgA })).status === 403, "Member removed hours");
  assert((await api(removePath, { method: "DELETE", cookie: bob.cookie, org: orgB })).status === 404, "Cross-tenant hours removed");
  assert((await api(removePath, { method: "DELETE", cookie: alice.cookie, org: orgA })).status === 200, "Hours removal failed");
  const ownerPage = await api(`/dashboard/booking?org=${orgA}`, { cookie: alice.cookie });
  const ownerHtml = await ownerPage.text();
  assert(ownerPage.status === 200 && ownerHtml.includes("Taglio") && ownerHtml.includes("Giulia") && ownerHtml.includes("Nuovo servizio"), "Owner booking page lacks catalog or editor");
  const memberPage = await api(`/dashboard/booking?org=${orgA}`, { cookie: carol.cookie });
  const memberHtml = await memberPage.text();
  assert(memberPage.status === 200 && memberHtml.includes("Taglio") && !memberHtml.includes("Nuovo servizio"), "Member booking page exposed editor");
  const deniedPage = await api(`/dashboard/booking?org=${orgA}`, { cookie: bob.cookie });
  const deniedHtml = await deniedPage.text();
  assert(!deniedHtml.includes("Taglio") && !deniedHtml.includes("Giulia") && deniedHtml.includes("could not be found"), `Cross-tenant booking page allowed: ${deniedPage.status}`);
  try {
    await runtimeDb.query("INSERT INTO app.staff_services (organization_id, staff_id, service_id) VALUES ($1, $2, $3)", [orgA, staff.id, otherService.id]);
    throw new Error("Cross-tenant service FK accepted");
  } catch (error) { if (error.code !== "23503") throw error; }
  console.log("Booking catalog integration: roles, cross-tenant deny, service/staff/hour setup, overlap concurrency, FK and server-rendered page passed");
} finally {
  if (server && server.exitCode === null) { server.kill("SIGTERM"); await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(5000)]); }
  await runtimeDb.end().catch(() => undefined);
  if (connected) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
