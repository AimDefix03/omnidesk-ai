import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (!process.env.MIGRATION_DATABASE_URL || !process.env.DATABASE_URL) throw new Error("Database URLs are required");
const name = `omnidesk_booking_test_${randomBytes(6).toString("hex")}`;
const workerRole = `${name}_worker_role`;
const workerLogin = `${name}_worker_login`;
const workerPassword = randomBytes(24).toString("hex");
const adminUrl = process.env.MIGRATION_DATABASE_URL;
const isolatedAdminUrl = new URL(adminUrl);
isolatedAdminUrl.pathname = `/${name}`;
const isolatedRuntimeUrl = new URL(process.env.DATABASE_URL);
isolatedRuntimeUrl.pathname = `/${name}`;
const isolatedWorkerUrl = new URL(isolatedRuntimeUrl);
isolatedWorkerUrl.username = workerLogin;
isolatedWorkerUrl.password = workerPassword;
const admin = new pg.Client({ connectionString: adminUrl });
const testDb = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
const runtimeDb = new pg.Client({ connectionString: isolatedRuntimeUrl.toString() });
const workerDb = new pg.Client({ connectionString: isolatedWorkerUrl.toString() });
const cwd = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const bookingProxySecret = randomBytes(32).toString("hex");
const bookingIpHashKey = randomBytes(32).toString("hex");
let connected = false;
let workerRoleCreated = false;
let workerLoginCreated = false;
const tenantReaderLogins = [];
let server;
let mockEmailServer;

function assert(condition, message) { if (!condition) throw new Error(message); }
async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert(address && typeof address !== "string", "Could not allocate port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

async function verifyAppointmentRowSecurity(organizationIds) {
  const counts = new Map((await testDb.query(`SELECT organization_id, count(*)::int AS count
    FROM app.appointments WHERE organization_id = ANY($1::uuid[]) GROUP BY organization_id`,
  [organizationIds])).rows.map((row) => [row.organization_id, row.count]));
  const readers = organizationIds.map((organizationId, index) => {
    const login = `${name}_reader_${index}`;
    const password = randomBytes(24).toString("hex");
    const url = new URL(isolatedRuntimeUrl);
    url.username = login;
    url.password = password;
    return { login, password, organizationId, reader: new pg.Client({ connectionString: url.toString() }) };
  });
  try {
    await testDb.query("ALTER TABLE app.appointments ENABLE ROW LEVEL SECURITY");
    for (const { login, password, organizationId } of readers) {
      assert(counts.get(organizationId) > 0, "RLS test requires appointments for both organizations");
      await admin.query(`CREATE ROLE "${login}" LOGIN NOINHERIT NOBYPASSRLS PASSWORD '${password}'`);
      tenantReaderLogins.push(login);
      await testDb.query(`GRANT USAGE ON SCHEMA app TO "${login}"`);
      await testDb.query(`GRANT SELECT (id, organization_id) ON app.appointments TO "${login}"`);
      const { rows: [{ sql }] } = await testDb.query(`SELECT format(
        'CREATE POLICY %I ON app.appointments FOR SELECT TO %I USING (organization_id = %L::uuid)',
        $1::text, $1::text, $2::uuid) AS sql`, [login, organizationId]);
      await testDb.query(sql);
    }

    for (const { reader, organizationId } of readers) {
      await reader.connect();
      const { rows: visible } = await reader.query("SELECT organization_id FROM app.appointments");
      assert(visible.length === counts.get(organizationId) &&
        visible.every((row) => row.organization_id === organizationId),
      "RLS did not confine appointment reads to the authenticated database role");
      const otherOrganization = organizationIds.find((id) => id !== organizationId);
      const excluded = await reader.query("SELECT id FROM app.appointments WHERE organization_id = $1", [otherOrganization]);
      assert(excluded.rowCount === 0, "RLS returned appointments explicitly requested from another organization");
    }

    const [first] = readers;
    await testDb.query(`DROP POLICY "${first.login}" ON app.appointments`);
    const withoutPolicy = await first.reader.query("SELECT id FROM app.appointments");
    assert(withoutPolicy.rowCount === 0, "RLS returned appointments without a policy for the login");
  } finally {
    await Promise.allSettled(readers.map(({ reader }) => reader.end()));
  }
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
  await testDb.connect();
  const workerRoleSql = await readFile(new URL("../ops/notification-worker-role.sql", import.meta.url), "utf8");
  await testDb.query(workerRoleSql.replaceAll("omnidesk_notifications", workerRole));
  workerRoleCreated = true;
  await admin.query(`CREATE ROLE "${workerLogin}" LOGIN PASSWORD '${workerPassword}'`);
  workerLoginCreated = true;
  await admin.query(`GRANT "${workerRole}" TO "${workerLogin}" WITH INHERIT TRUE, SET FALSE`);
  await workerDb.connect();
  for (const sql of [
    "SELECT 1 FROM public.session WHERE false",
    "SELECT 1 FROM app.memberships WHERE false",
    "SELECT 1 FROM app.knowledge_documents WHERE false",
    "SELECT customer_name FROM app.appointments WHERE false",
    "UPDATE app.appointments SET customer_contact = NULL WHERE false",
    "UPDATE app.outbox_events SET organization_id = NULL WHERE false",
    "DELETE FROM app.outbox_events WHERE false",
  ]) {
    try {
      await workerDb.query(sql);
      throw new Error("Worker database role accepted a forbidden operation");
    } catch (error) {
      if (error.code !== "42501") throw error;
    }
  }
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: origin, AUTH_VERIFICATION_MODE: "off", AUTH_RATE_LIMIT_ENABLED: "false", PUBLIC_BOOKING_ENABLED: "true", PUBLIC_BOOKING_PROXY_SECRET: bookingProxySecret, PUBLIC_BOOKING_IP_HASH_KEY: bookingIpHashKey }, stdio: "ignore",
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js exited");
    try { if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch { /* Starting. */ }
    await delay(250);
  }
  assert(ready, "Next.js did not become ready");
  const api = (path, { method = "GET", cookie, org, body, idempotencyKey } = {}) => fetch(`${origin}${path}`, {
    method, headers: { "x-booking-proxy-secret": bookingProxySecret, "x-booking-client-ip": "203.0.113.12", ...(cookie ? { cookie } : {}), ...(org ? { "x-organization-id": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}), ...(method === "GET" ? {} : { origin }) },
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
  const historyPath = "/api/v1/booking/history";
  const nowForHistory = new Date();
  const monthForHistory = (offset) => new Date(Date.UTC(nowForHistory.getUTCFullYear(), nowForHistory.getUTCMonth() + offset, 1)).toISOString().slice(0, 10);
  const eligibleMonth = monthForHistory(-6);
  await testDb.query(`INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count)
    VALUES ($1, $3::date, 'confirmed', 7), ($2, $3::date, 'cancelled', 9),
           ($1, $4::date, 'confirmed', 5), ($1, $5::date, 'confirmed', 5)`,
  [orgA, orgB, eligibleMonth, monthForHistory(-1), monthForHistory(-16)]);
  await testDb.query(`INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count)
    VALUES ($1, $2::date, 'cancelled', 3)`, [orgA, eligibleMonth]);
  assert((await api(historyPath, { org: orgA })).status === 401, "Anonymous monthly history read allowed");
  assert((await api(historyPath, { cookie: bob.cookie, org: orgA })).status === 404, "Cross-tenant monthly history read allowed");
  assert((await api(historyPath, { cookie: carol.cookie, org: orgA })).status === 403, "Member monthly history read allowed");
  assert((await api(historyPath, { cookie: alice.cookie, org: randomUUID() })).status === 404, "Unknown tenant monthly history read allowed");
  assert((await api(historyPath, { cookie: alice.cookie, org: "invalid" })).status === 400, "Invalid monthly history selector accepted");
  const aliceHistory = await api(historyPath, { cookie: alice.cookie, org: orgA });
  assert(aliceHistory.status === 200 && aliceHistory.headers.get("cache-control") === "no-store", "Owner monthly history read failed or was cacheable");
  const aliceHistoryBody = await aliceHistory.json();
  assert(JSON.stringify(aliceHistoryBody.history) === JSON.stringify([{ month: eligibleMonth.slice(0, 7), status: "confirmed", count: 7 }]),
    "Monthly history exposed recent, expired, staging or other-tenant counts");
  assert(!JSON.stringify(aliceHistoryBody).includes(orgA) && !JSON.stringify(aliceHistoryBody).includes(orgB),
    "Monthly history response exposed tenant identifiers");
  const bobHistory = await api(historyPath, { cookie: bob.cookie, org: orgB });
  assert(bobHistory.status === 200 && JSON.stringify((await bobHistory.json()).history) ===
    JSON.stringify([{ month: eligibleMonth.slice(0, 7), status: "cancelled", count: 9 }]),
  "Monthly history did not isolate tenant B");
  await testDb.query("UPDATE app.memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2", [orgA, carol.id]);
  const adminHistory = await api(historyPath, { cookie: carol.cookie, org: orgA });
  assert(adminHistory.status === 200 && JSON.stringify((await adminHistory.json()).history) === JSON.stringify(aliceHistoryBody.history),
    "Admin monthly history read failed");
  await testDb.query("UPDATE app.memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2", [orgA, carol.id]);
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

  const newStaffResponse = await api("/api/v1/booking/staff", { method: "POST", cookie: alice.cookie, org: orgA, body: { displayName: "Marco" } });
  assert(newStaffResponse.status === 201, "Booking staff setup failed");
  const bookingStaff = (await newStaffResponse.json()).staff;
  assert((await api(`/api/v1/booking/staff/${bookingStaff.id}/services`, { method: "POST", cookie: alice.cookie, org: orgA, body: { serviceId: service.id } })).status === 201, "Booking service assignment failed");
  for (let weekday = 0; weekday < 7; weekday += 1) {
    const response = await api(`/api/v1/booking/staff/${bookingStaff.id}/hours`, { method: "POST", cookie: alice.cookie, org: orgA, body: { weekday, startMinute: 540, endMinute: 1020 } });
    assert(response.status === 201, `Booking hours setup failed for weekday ${weekday}`);
  }
  const localParts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(Date.now() + 2 * 86_400_000));
  const localValues = Object.fromEntries(localParts.map((part) => [part.type, part.value]));
  const localDay = `${localValues.year}-${localValues.month}-${localValues.day}`;
  const availabilityPath = `/api/v1/booking/availability?serviceId=${service.id}&day=${localDay}`;
  assert((await api(availabilityPath, { cookie: bob.cookie, org: orgA })).status === 404, "Cross-tenant availability allowed");
  assert((await api(availabilityPath, { cookie: carol.cookie, org: orgA })).status === 200, "Member availability denied");
  const availableResponse = await api(availabilityPath, { cookie: alice.cookie, org: orgA });
  assert(availableResponse.status === 200, "Availability request failed");
  const available = await availableResponse.json();
  const slot = available.slots.find((item) => item.staffId === bookingStaff.id);
  assert(slot && available.timeZone === "Europe/Rome", "Expected booking slot missing");
  const wallFormatter = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const wall = (value) => { const parts = Object.fromEntries(wallFormatter.formatToParts(new Date(value)).map((part) => [part.type, part.value])); return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`; };
  const closureBody = { staffId: bookingStaff.id, startsLocal: wall(slot.startsAt), endsLocal: wall(slot.endsAt), reason: "Assenza test" };
  assert((await api("/api/v1/booking/closures", { method: "POST", cookie: carol.cookie, org: orgA, body: closureBody })).status === 403, "Member created closure");
  assert((await api("/api/v1/booking/closures", { method: "POST", cookie: bob.cookie, org: orgA, body: closureBody })).status === 404, "Cross-tenant closure created");
  const closureResponse = await api("/api/v1/booking/closures", { method: "POST", cookie: alice.cookie, org: orgA, body: closureBody });
  assert(closureResponse.status === 201, `Closure creation failed: ${closureResponse.status}`);
  const closure = (await closureResponse.json()).closure;
  const blockedSlots = (await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots;
  assert(!blockedSlots.some((item) => item.staffId === bookingStaff.id && item.startsAt === slot.startsAt), "Closure did not hide slot");
  assert((await api(`/api/v1/booking/closures/${closure.id}`, { method: "DELETE", cookie: bob.cookie, org: orgB })).status === 404, "Cross-tenant closure deleted");
  assert((await api(`/api/v1/booking/closures/${closure.id}`, { method: "DELETE", cookie: alice.cookie, org: orgA })).status === 200, "Closure removal failed");

  const appointmentPath = "/api/v1/booking/appointments";
  const bookingBody = { serviceId: service.id, staffId: bookingStaff.id, startsAt: slot.startsAt, customer: { name: "Cliente test", contact: "test@example.invalid" }, confirmed: true };
  assert((await api(appointmentPath, { method: "POST", org: orgA, body: bookingBody, idempotencyKey: randomUUID() })).status === 401, "Anonymous booking allowed");
  assert((await api(appointmentPath, { method: "POST", cookie: bob.cookie, org: orgA, body: bookingBody, idempotencyKey: randomUUID() })).status === 404, "Cross-tenant booking allowed");
  assert((await api(appointmentPath, { method: "POST", cookie: carol.cookie, org: orgA, body: bookingBody, idempotencyKey: randomUUID() })).status === 403, "Member booking allowed");
  assert((await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { ...bookingBody, confirmed: false }, idempotencyKey: randomUUID() })).status === 422, "Booking without confirmation allowed");
  const keys = [randomUUID(), randomUUID()];
  const concurrentBookings = await Promise.all(keys.map((idempotencyKey) => api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: bookingBody, idempotencyKey })));
  assert(concurrentBookings.map((item) => item.status).sort().join(",") === "201,409", `Concurrent double booking results: ${concurrentBookings.map((item) => item.status).join(",")}`);
  const winnerIndex = concurrentBookings.findIndex((item) => item.status === 201);
  const createdBooking = (await concurrentBookings[winnerIndex].json()).appointment;
  assert(createdBooking.status === "confirmed" && createdBooking.startsAt === slot.startsAt, "Booking confirmation incorrect");
  const replay = await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: bookingBody, idempotencyKey: keys[winnerIndex] });
  assert(replay.status === 200 && (await replay.json()).appointment.id === createdBooking.id, "Idempotent retry duplicated booking");
  const changed = await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { ...bookingBody, customer: { ...bookingBody.customer, name: "Other customer" } }, idempotencyKey: keys[winnerIndex] });
  assert(changed.status === 409 && (await changed.json()).code === "idempotency_conflict", "Changed payload reused idempotency key");
  const afterBooking = (await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots;
  assert(!afterBooking.some((item) => item.staffId === bookingStaff.id && item.startsAt === slot.startsAt), "Booked slot still available");
  const secondSlot = afterBooking.find((item) => item.staffId === bookingStaff.id);
  assert(secondSlot, "Second available slot missing");
  const secondBody = { ...bookingBody, startsAt: secondSlot.startsAt, customer: { name: "Secondo cliente", contact: "second@example.invalid" } };
  const sameKey = randomUUID();
  const sameKeyBookings = await Promise.all([1, 2].map(() => api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: secondBody, idempotencyKey: sameKey })));
  assert(sameKeyBookings.map((item) => item.status).sort().join(",") === "200,201", `Concurrent idempotent results: ${sameKeyBookings.map((item) => item.status).join(",")}`);
  const sameKeyResults = await Promise.all(sameKeyBookings.map((item) => item.json()));
  assert(sameKeyResults[0].appointment.id === sameKeyResults[1].appointment.id, "Concurrent same-key requests created different appointments");
  const bookedWeekday = (new Date(`${localDay}T00:00:00Z`).getUTCDay() + 6) % 7;
  const bookedHours = (await api(catalogPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).hours.find((item) => item.staffId === bookingStaff.id && item.weekday === bookedWeekday);
  assert(bookedHours, "Booked weekly hours missing");
  const removeBookedHours = await api(`/api/v1/booking/staff/${bookingStaff.id}/hours/${bookedHours.id}`, { method: "DELETE", cookie: alice.cookie, org: orgA });
  assert(removeBookedHours.status === 409 && (await removeBookedHours.json()).code === "hours_in_use", "Booked weekly hours were removed");
  assert((await api("/api/v1/booking/closures", { method: "POST", cookie: alice.cookie, org: orgA, body: closureBody })).status === 409, "Closure overlapped confirmed appointment");
  assert((await api(appointmentPath, { cookie: carol.cookie, org: orgA })).status === 403, "Member read customer appointment data");
  assert((await api(appointmentPath, { cookie: bob.cookie, org: orgA })).status === 404, "Cross-tenant appointment read allowed");
  const listed = await api(appointmentPath, { cookie: alice.cookie, org: orgA });
  assert(listed.status === 200 && (await listed.json()).appointments.length === 2, "Owner appointment list incorrect");
  const audit = await runtimeDb.query("SELECT a.status, count(e.id)::int AS events FROM app.appointments a LEFT JOIN app.outbox_events e ON e.organization_id = a.organization_id AND e.appointment_id = a.id WHERE a.organization_id = $1 GROUP BY a.status", [orgA]);
  assert(audit.rows.length === 1 && audit.rows[0].status === "confirmed" && audit.rows[0].events === 2, "Commit or outbox event missing/duplicated");
  const pendingOutbox = await runtimeDb.query("SELECT status, event_type FROM app.outbox_events WHERE organization_id = $1", [orgA]);
  assert(pendingOutbox.rows[0]?.status === "pending" && pendingOutbox.rows[0]?.event_type === "appointment.created", "Outbox state incorrect");
  try {
    await runtimeDb.query("INSERT INTO app.appointments (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact, created_by_user_id) VALUES ($1, $2, $3, $4, $5, 'Overlap', 'test@example.invalid', $6)", [orgA, service.id, bookingStaff.id, slot.startsAt, slot.endsAt, alice.id]);
    throw new Error("Database allowed overlapping appointments");
  } catch (error) { if (error.code !== "23P01") throw error; }
  const thirdSlot = (await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots.find((item) => item.staffId === bookingStaff.id);
  assert(thirdSlot, "Third available slot missing");
  const thirdBody = { ...bookingBody, startsAt: thirdSlot.startsAt, customer: { name: "Terzo cliente", contact: "third@example.invalid" } };
  const rollbackKey = randomUUID();
  await testDb.query("CREATE FUNCTION app.reject_outbox_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test outbox failure'; END; $$");
  await testDb.query("CREATE TRIGGER reject_outbox_test BEFORE INSERT ON app.outbox_events FOR EACH ROW EXECUTE FUNCTION app.reject_outbox_test()");
  const rolledBack = await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: thirdBody, idempotencyKey: rollbackKey });
  assert(rolledBack.status === 500, "Outbox failure did not fail booking");
  const afterRollback = await testDb.query("SELECT (SELECT count(*)::int FROM app.appointments WHERE organization_id = $1) AS appointments, (SELECT count(*)::int FROM app.booking_idempotency WHERE organization_id = $1 AND idempotency_key = $2) AS reservations", [orgA, rollbackKey]);
  assert(afterRollback.rows[0].appointments === 2 && afterRollback.rows[0].reservations === 0, "Outbox failure left a committed appointment or idempotency key");
  await testDb.query("DROP TRIGGER reject_outbox_test ON app.outbox_events");
  await testDb.query("DROP FUNCTION app.reject_outbox_test()");
  assert((await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body: thirdBody, idempotencyKey: rollbackKey })).status === 201, "Retry after transaction rollback failed");
  const thirdAppointment = (await api(appointmentPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).appointments.find((item) => item.customerContact === "third@example.invalid");
  assert(thirdAppointment?.version === 1, "New appointment version missing");
  const fourthSlot = (await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots.find((item) => item.staffId === bookingStaff.id);
  assert(fourthSlot, "Reschedule destination slot missing");
  const changePath = `${appointmentPath}/${thirdAppointment.id}`;
  const rescheduleBody = { action: "reschedule", expectedVersion: 1, startsAt: fourthSlot.startsAt };
  assert((await api(changePath, { method: "PATCH", cookie: carol.cookie, org: orgA, body: rescheduleBody })).status === 403, "Member rescheduled appointment");
  assert((await api(changePath, { method: "PATCH", cookie: bob.cookie, org: orgB, body: rescheduleBody })).status === 404, "Cross-tenant appointment rescheduled");
  const rescheduled = await api(changePath, { method: "PATCH", cookie: alice.cookie, org: orgA, body: rescheduleBody });
  assert(rescheduled.status === 200 && (await rescheduled.json()).appointment.version === 2, "Reschedule failed");
  assert((await api(changePath, { method: "PATCH", cookie: alice.cookie, org: orgA, body: rescheduleBody })).status === 409, "Stale appointment version accepted");
  const occupiedMove = await api(changePath, { method: "PATCH", cookie: alice.cookie, org: orgA, body: { action: "reschedule", expectedVersion: 2, startsAt: slot.startsAt } });
  assert(occupiedMove.status === 409 && (await occupiedMove.json()).code === "slot_unavailable", "Reschedule onto occupied slot accepted");
  assert((await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots.some((item) => item.staffId === bookingStaff.id && item.startsAt === thirdSlot.startsAt), "Old slot did not reopen after reschedule");
  const cancelled = await api(changePath, { method: "PATCH", cookie: alice.cookie, org: orgA, body: { action: "cancel", expectedVersion: 2 } });
  assert(cancelled.status === 200 && (await cancelled.json()).appointment.version === 3, "Cancellation failed");
  const cancellationReplay = await api(changePath, { method: "PATCH", cookie: alice.cookie, org: orgA, body: { action: "cancel", expectedVersion: 2 } });
  assert(cancellationReplay.status === 200 && (await cancellationReplay.json()).appointment.replayed === true, "Cancellation retry was not idempotent");
  assert((await api(availabilityPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json())).slots.some((item) => item.staffId === bookingStaff.id && item.startsAt === fourthSlot.startsAt), "Cancelled slot did not reopen");
  const lifecycleEvents = await testDb.query("SELECT event_type, appointment_version FROM app.outbox_events WHERE organization_id = $1 AND appointment_id = $2 ORDER BY appointment_version", [orgA, thirdAppointment.id]);
  assert(lifecycleEvents.rows.map((row) => `${row.event_type}:${row.appointment_version}`).join(",") === "appointment.created:1,appointment.rescheduled:2,appointment.cancelled:3", "Lifecycle outbox events missing or duplicated");

  const linkPath = "/api/v1/booking/public-links";
  assert((await api(linkPath, { method: "POST", cookie: carol.cookie, org: orgA })).status === 403, "Member created public link");
  assert((await api(linkPath, { method: "POST", cookie: bob.cookie, org: orgA })).status === 404, "Cross-tenant public link created");
  const linkResponse = await api(linkPath, { method: "POST", cookie: alice.cookie, org: orgA });
  assert(linkResponse.status === 201, "Public link creation failed");
  const link = (await linkResponse.json()).link;
  assert(link.token.length === 43, "Public token entropy incorrect");
  const linkList = await api(linkPath, { cookie: alice.cookie, org: orgA }).then((response) => response.json());
  assert(linkList.links.length === 1 && !JSON.stringify(linkList).includes(link.token), "Public token exposed by list API");
  const publicPage = await api(`/book/${link.token}`);
  const publicHtml = await publicPage.text();
  assert(publicPage.status === 200 && publicHtml.includes("Booking A") && !publicHtml.includes("Cliente test"), "Public page failed or leaked customer data");
  const publicAvailability = `/api/v1/public/booking/${link.token}/availability?serviceId=${service.id}&day=${localDay}`;
  assert((await fetch(`${origin}${publicAvailability}`, { headers: { "x-forwarded-for": "203.0.113.99" } })).status === 403, "Spoofed forwarding header bypassed proxy guard");
  assert((await fetch(`${origin}${publicAvailability}`, { headers: { "x-booking-proxy-secret": bookingProxySecret, "x-booking-client-ip": "203.0.113.12, 203.0.113.99" } })).status === 403, "Non-canonical client IP accepted");
  assert((await api(publicAvailability)).status === 200, "Public availability denied");
  const ipLimits = await testDb.query("SELECT ip_hash, request_count FROM app.public_booking_ip_limits");
  assert(ipLimits.rows.length === 1 && /^[a-f0-9]{64}$/.test(ipLimits.rows[0].ip_hash), "Public client IP was not stored as a hash");
  for (const clientIp of ["2001:0db8:0:0:0:0:0:1", "2001:db8::1"]) {
    assert((await fetch(`${origin}${publicAvailability}`, { headers: { "x-booking-proxy-secret": bookingProxySecret, "x-booking-client-ip": clientIp } })).status === 200, "Canonical IPv6 request denied");
  }
  const ipv6Limit = await testDb.query("SELECT request_count FROM app.public_booking_ip_limits WHERE ip_hash <> $1", [ipLimits.rows[0].ip_hash]);
  assert(ipv6Limit.rows.length === 1 && ipv6Limit.rows[0].request_count === 2, "Equivalent IPv6 addresses bypassed the shared IP limit");
  await testDb.query("UPDATE app.public_booking_ip_limits SET request_count = 99");
  const ipRace = await Promise.all([api(publicAvailability), api(publicAvailability)]);
  assert(ipRace.map((response) => response.status).sort().join(",") === "200,429", "Concurrent IP limit did not admit exactly one request");
  await testDb.query("UPDATE app.public_booking_ip_limits SET request_count = 100, booking_count = 10, window_started_at = CURRENT_TIMESTAMP - INTERVAL '2 hours'");
  assert((await api(publicAvailability)).status === 200, "Expired IP limit window did not reset");
  const publicSlot = (await api(publicAvailability).then((response) => response.json())).slots.find((item) => item.staffId === bookingStaff.id);
  assert(publicSlot, "Public slot missing");
  const publicBookingPath = `/api/v1/public/booking/${link.token}/appointments`;
  const publicBody = { ...bookingBody, startsAt: publicSlot.startsAt, customer: { name: "Cliente pubblico", contact: "public@example.invalid" } };
  await testDb.query("UPDATE app.public_booking_ip_limits SET booking_count = 9");
  assert((await api(publicBookingPath, { method: "POST", body: { ...publicBody, customer: { ...publicBody.customer, contact: "12345" } }, idempotencyKey: randomUUID() })).status === 422, "IP booking attempt below limit rejected");
  const ipBookingDenied = await api(publicBookingPath, { method: "POST", body: publicBody, idempotencyKey: randomUUID() });
  assert(ipBookingDenied.status === 429 && (await ipBookingDenied.json()).code === "booking_ip_rate_limited", "IP booking attempt limit not enforced");
  await testDb.query("UPDATE app.public_booking_ip_limits SET booking_count = 0");
  assert((await api(publicBookingPath, { method: "POST", body: { ...publicBody, customer: { ...publicBody.customer, contact: "12345" } }, idempotencyKey: randomUUID() })).status === 422, "Public booking accepted a non-email contact");
  assert((await api(`/api/v1/public/booking/${randomBytes(32).toString("base64url")}/availability?serviceId=${service.id}&day=${localDay}`)).status === 404, "Unknown public token accepted");
  assert((await api(publicBookingPath, { method: "POST", body: { ...publicBody, serviceId: otherService.id }, idempotencyKey: randomUUID() })).status === 409, "Public link booked another tenant service");
  assert((await fetch(`${origin}${publicBookingPath}`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(publicBody) })).status === 403, "Public booking without Origin accepted");
  const publicBooking = await api(publicBookingPath, { method: "POST", body: publicBody, idempotencyKey: randomUUID() });
  assert(publicBooking.status === 201, `Public booking failed: ${publicBooking.status}`);
  const publicAppointment = (await publicBooking.json()).appointment;
  const publicProvenance = await testDb.query("SELECT public_booking_link_id FROM app.appointments WHERE organization_id = $1 AND id = $2", [orgA, publicAppointment.id]);
  assert(publicProvenance.rows[0]?.public_booking_link_id === link.id, "Public booking provenance missing");

  const settingsPath = "/api/v1/organizations/current/settings";
  const revocableLink = await api(linkPath, { method: "POST", cookie: alice.cookie, org: orgA });
  assert(revocableLink.status === 201, "Could not create the revocation fixture");
  const toRevoke = (await revocableLink.json()).link;
  const settings = (await (await api(settingsPath, { cookie: alice.cookie, org: orgA })).json()).settings;
  const setModules = (enabledModules, expectedVersion) => api(settingsPath, { method: "PATCH", cookie: alice.cookie, org: orgA,
    body: { name: settings.name, timeZone: settings.timeZone, expectedVersion, enabledModules } });
  const paused = await setModules(settings.enabledModules.filter((module) => module !== "booking"), settings.version);
  assert(paused.ok, "Pausing the booking module failed");
  const pausedVersion = (await paused.json()).settings.version;
  const beforePause = (await testDb.query(
    "SELECT request_count, booking_count FROM app.public_booking_links WHERE organization_id = $1 AND id = $2", [orgA, link.id],
  )).rows[0];
  assert((await api(`/book/${link.token}`)).status === 404, "A paused organization still exposed the public booking page");
  assert((await api(publicAvailability)).status === 404, "A paused organization still exposed public availability");
  assert((await api(publicBookingPath, { method: "POST", body: publicBody, idempotencyKey: randomUUID() })).status === 404,
    "A paused organization still accepted public appointments");
  const afterPause = (await testDb.query(
    "SELECT request_count, booking_count FROM app.public_booking_links WHERE organization_id = $1 AND id = $2", [orgA, link.id],
  )).rows[0];
  assert(JSON.stringify(beforePause) === JSON.stringify(afterPause), "A disabled booking link consumed its own quota");
  const pausedLinks = await api(linkPath, { cookie: alice.cookie, org: orgA });
  assert(pausedLinks.ok && (await pausedLinks.json()).links.some((item) => item.id === toRevoke.id), "Owner could not inspect links while Booking was paused");
  assert((await api(linkPath, { method: "POST", cookie: alice.cookie, org: orgA })).status === 403, "Paused Booking created a new link");
  assert((await api(`${linkPath}/${toRevoke.id}`, { method: "DELETE", cookie: alice.cookie, org: orgA })).ok,
    "Owner could not revoke a link while Booking was paused");
  assert((await setModules(settings.enabledModules, pausedVersion)).ok, "Reactivating the booking module failed");
  assert((await api(publicAvailability)).status === 200, "An eligible public link did not resume after reactivation");
  assert((await api(publicAvailability.replace(link.token, toRevoke.token))).status === 404, "Reactivation restored a revoked link");

  await testDb.query("BEGIN");
  let inFlight;
  try {
    await testDb.query("UPDATE app.organizations SET enabled_modules = array_remove(enabled_modules, 'booking') WHERE id = $1", [orgA]);
    inFlight = api(publicBookingPath, { method: "POST", body: publicBody, idempotencyKey: randomUUID() });
    let waiting = false;
    for (let attempt = 0; attempt < 70 && !waiting; attempt += 1) {
      await testDb.query("SELECT pg_stat_clear_snapshot()");
      const { rows: [state] } = await testDb.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
          AND query LIKE '%ANY(enabled_modules) FOR SHARE%'
      ) AS waiting`);
      waiting = state.waiting;
      if (!waiting) await delay(25);
    }
    assert(waiting, "Public booking did not wait for the module change");
  } finally {
    await testDb.query("COMMIT");
  }
  assert((await inFlight).status === 404, "In-flight public booking ignored the committed module change");
  const latest = await api(settingsPath, { cookie: alice.cookie, org: orgA });
  assert(latest.ok && (await setModules(settings.enabledModules, (await latest.json()).settings.version)).ok,
    "Could not restore the booking module after the concurrent pause");

  await testDb.query("UPDATE app.public_booking_links SET request_count = 199 WHERE id = $1", [link.id]);
  assert((await api(publicAvailability)).status === 200, "Public link request below limit rejected");
  assert((await api(publicAvailability)).status === 429, "Public link request limit not enforced");
  assert((await api(`${linkPath}/${link.id}`, { method: "DELETE", cookie: bob.cookie, org: orgB })).status === 404, "Cross-tenant link revoked");
  assert((await api(`${linkPath}/${link.id}`, { method: "DELETE", cookie: alice.cookie, org: orgA })).status === 200, "Link revocation failed");
  await testDb.query("UPDATE app.public_booking_links SET request_count = 0 WHERE id = $1", [link.id]);
  assert((await api(publicAvailability)).status === 404, "Revoked public link remained usable");
  await testDb.query("UPDATE app.public_booking_ip_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours'");
  const pruned = spawnSync(process.execPath, [fileURLToPath(new URL("prune-public-booking-ip-limits.mjs", import.meta.url))], {
    cwd, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString() }, stdio: "ignore",
  });
  assert(!pruned.error && pruned.status === 0, "IP counter pruning failed");
  assert((await testDb.query("SELECT count(*)::integer AS count FROM app.public_booking_ip_limits")).rows[0].count === 0, "Expired IP hash retained after pruning");

  const queuedBeforeMissingConfig = (await testDb.query("SELECT count(*)::integer AS count FROM app.outbox_events WHERE status = 'pending'")).rows[0].count;
  for (const [args, key, from] of [[[], "", "test@example.invalid"], [["--loop"], "secret-test-sentinel", ""]]) {
    const inactive = spawnSync(process.execPath, [fileURLToPath(new URL("notification-worker.mjs", import.meta.url)), ...args], {
      cwd, env: { ...process.env, DATABASE_URL: isolatedWorkerUrl.toString(), RESEND_API_KEY: key, RESEND_FROM_EMAIL: from },
      encoding: "utf8",
    });
    assert(inactive.status === 78 && inactive.stderr.includes("Email worker configuration missing") &&
      !`${inactive.stdout}${inactive.stderr}`.includes("secret-test-sentinel"),
    "Email worker did not report missing credentials safely");
  }
  assert((await testDb.query("SELECT count(*)::integer AS count FROM app.outbox_events WHERE status = 'pending'")).rows[0].count === queuedBeforeMissingConfig,
    "Email worker consumed an event without credentials");

  let failFirstEmail = true;
  const deliveries = [];
  mockEmailServer = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    deliveries.push({ key: request.headers["idempotency-key"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    response.writeHead(failFirstEmail ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: randomUUID() }));
    failFirstEmail = false;
  });
  const emailPort = await freePort();
  await new Promise((resolve) => mockEmailServer.listen(emailPort, "127.0.0.1", resolve));
  function startWorker(port, args = [], stdio = "ignore") {
    return spawn(process.execPath, [fileURLToPath(new URL("notification-worker.mjs", import.meta.url)), ...args], {
      cwd, env: { ...process.env, DATABASE_URL: isolatedWorkerUrl.toString(), RESEND_API_KEY: "test-key-not-real", RESEND_FROM_EMAIL: "test@example.invalid", RESEND_API_URL: `http://127.0.0.1:${port}/emails` }, stdio,
    });
  }
  async function runWorker(port = emailPort) {
    const child = startWorker(port);
    const code = await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(15000).then(() => { child.kill("SIGKILL"); return -1; })]);
    assert(code === 0, `Email worker failed: ${code}`);
  }
  await runWorker();
  const firstDelivery = await testDb.query("SELECT status, count(*)::int AS count FROM app.outbox_events WHERE organization_id = $1 GROUP BY status", [orgA]);
  assert(firstDelivery.rows.some((row) => row.status === "pending") && firstDelivery.rows.some((row) => row.status === "succeeded") && firstDelivery.rows.some((row) => row.status === "skipped"), "Worker retry/supersession states incorrect");
  await testDb.query("UPDATE app.outbox_events SET next_attempt_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE organization_id = $1 AND status = 'pending'", [orgA]);
  await runWorker();
  const remainingEvents = await testDb.query("SELECT count(*)::int AS count FROM app.outbox_events WHERE organization_id = $1 AND status IN ('pending', 'processing')", [orgA]);
  assert(remainingEvents.rows[0].count === 0 && deliveries.length >= 2, "Worker did not settle retryable events");
  assert(deliveries.every((item) => typeof item.key === "string" && item.body.to.length === 1), "Worker sent email without stable idempotency key or recipient");
  await new Promise((resolve) => mockEmailServer.close(resolve));
  mockEmailServer = null;
  const currentDelivered = await testDb.query(`SELECT e.id FROM app.outbox_events e
    JOIN app.appointments a ON a.id = e.appointment_id AND a.organization_id = e.organization_id
    WHERE e.organization_id = $1 AND e.status = 'succeeded' AND e.appointment_version = a.version LIMIT 1`, [orgA]);
  const reclaimedId = currentDelivered.rows[0]?.id;
  assert(reclaimedId, "No current delivered event available for lease recovery test");
  await testDb.query(`UPDATE app.outbox_events SET status = 'pending', attempt_count = 0,
    next_attempt_at = CURRENT_TIMESTAMP, processed_at = NULL, external_id = NULL, last_error_code = NULL, locked_at = NULL
    WHERE id = $1`, [reclaimedId]);
  let releaseFirst;
  let firstReceived;
  const firstRequest = new Promise((resolve) => { firstReceived = resolve; });
  let releaseSecond;
  let secondReceived;
  const secondRequest = new Promise((resolve) => { secondReceived = resolve; });
  let emailRequests = 0;
  mockEmailServer = createHttpServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    emailRequests += 1;
    if (emailRequests === 1) {
      firstReceived();
      await new Promise((resolve) => { releaseFirst = resolve; });
      response.writeHead(503);
    } else {
      secondReceived();
      await new Promise((resolve) => { releaseSecond = resolve; });
      response.writeHead(200, { "content-type": "application/json" });
    }
    response.end(JSON.stringify({ id: randomUUID() }));
  });
  const racePort = await freePort();
  await new Promise((resolve) => mockEmailServer.listen(racePort, "127.0.0.1", resolve));
  const staleWorker = runWorker(racePort);
  let recoveredWorker;
  try {
    await Promise.race([firstRequest, delay(5000).then(() => { throw new Error("First worker did not reach email provider"); })]);
    const expiredLease = await testDb.query(`UPDATE app.outbox_events SET locked_at = CURRENT_TIMESTAMP - INTERVAL '6 minutes'
      WHERE id = $1 AND status = 'processing'`, [reclaimedId]);
    assert(expiredLease.rowCount === 1, "First worker did not hold the expected lease");
    recoveredWorker = runWorker(racePort);
    await Promise.race([secondRequest, delay(5000).then(() => { throw new Error("Second worker did not reclaim the event"); })]);
    releaseFirst();
    await staleWorker;
    releaseSecond();
    await recoveredWorker;
  } finally {
    releaseFirst?.();
    releaseSecond?.();
    await Promise.allSettled([staleWorker, recoveredWorker].filter(Boolean));
  }
  const fenced = await testDb.query("SELECT status, attempt_count FROM app.outbox_events WHERE id = $1", [reclaimedId]);
  assert(emailRequests === 2 && fenced.rows[0]?.status === "succeeded" && fenced.rows[0]?.attempt_count === 2,
    "Stale worker overwrote the reclaimed delivery result");
  await new Promise((resolve) => mockEmailServer.close(resolve));
  mockEmailServer = null;
  const appointmentPage = await api(`/dashboard/booking/appointments?org=${orgA}`, { cookie: alice.cookie });
  assert(appointmentPage.status === 200 && (await appointmentPage.text()).includes("Cliente test"), "Owner appointment page missing confirmed booking");
  const deniedAppointmentPage = await api(`/dashboard/booking/appointments?org=${orgA}`, { cookie: bob.cookie });
  assert(!(await deniedAppointmentPage.text()).includes("Cliente test"), "Cross-tenant appointment page leaked customer data");

  const removedContactAppointment = (await testDb.query("SELECT appointment_id FROM app.outbox_events WHERE id = $1", [reclaimedId])).rows[0].appointment_id;
  await testDb.query(`UPDATE app.appointments SET customer_name = NULL, customer_contact = NULL,
    customer_anonymized_at = CURRENT_TIMESTAMP WHERE organization_id = $1 AND id = $2`, [orgA, removedContactAppointment]);
  const removedContactEvent = (await testDb.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, appointment_version)
    SELECT organization_id, id, 'appointment.created', version FROM app.appointments
    WHERE organization_id = $1 AND id = $2 RETURNING id`, [orgA, removedContactAppointment])).rows[0].id;
  await runWorker();
  const removedDelivery = (await testDb.query("SELECT status, last_error_code FROM app.outbox_events WHERE id = $1", [removedContactEvent])).rows[0];
  assert(removedDelivery.status === "skipped" && removedDelivery.last_error_code === "contact_removed",
    "Worker did not skip a synthetic appointment without customer contact");
  const removedContactPage = await api(`/dashboard/booking/appointments?org=${orgA}`, { cookie: alice.cookie });
  assert(removedContactPage.status === 200 && (await removedContactPage.text()).includes("Dati cliente rimossi"),
    "Owner page did not handle a synthetic appointment without customer data");

  const bobCounterBefore = (await testDb.query("SELECT mutation_count FROM app.booking_user_limits WHERE user_id = $1", [bob.id])).rows[0].mutation_count;
  await testDb.query("UPDATE app.booking_user_limits SET mutation_count = 59 WHERE user_id = $1", [alice.id]);
  const limitRace = await Promise.all([1, 2].map(() => api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: orgA, body: { name: "" } })));
  assert(limitRace.map((response) => response.status).sort().join(",") === "422,429", "Concurrent user limit did not admit exactly one mutation attempt");
  const limitedMutationPaths = [
    ["POST", "/api/v1/booking/services"], ["POST", "/api/v1/booking/staff"],
    ["POST", assignmentPath], ["POST", hoursPath], ["DELETE", removePath],
    ["POST", "/api/v1/booking/closures"], ["DELETE", `/api/v1/booking/closures/${closure.id}`],
    ["POST", appointmentPath], ["PATCH", changePath],
    ["POST", linkPath], ["DELETE", `${linkPath}/${link.id}`],
  ];
  for (const [method, path] of limitedMutationPaths) {
    const response = await api(path, { method, cookie: alice.cookie, org: orgA });
    assert(response.status === 429 && (await response.json()).code === "booking_user_rate_limited", `User limit bypassed on ${method} ${path}`);
  }
  assert((await api(catalogPath, { cookie: alice.cookie, org: orgA })).status === 200, "User mutation limit blocked a catalog read");
  assert((await api("/api/v1/booking/services", { method: "POST", cookie: bob.cookie, org: orgA, body: { name: "Wrong" } })).status === 404, "Rate limit masked cross-tenant denial");
  assert((await testDb.query("SELECT mutation_count FROM app.booking_user_limits WHERE user_id = $1", [bob.id])).rows[0].mutation_count === bobCounterBefore, "Cross-tenant request consumed another user's quota");
  assert((await api("/api/v1/booking/services", { method: "POST", cookie: carol.cookie, org: orgA, body: { name: "Wrong" } })).status === 403, "Rate limit masked member denial");
  const secondAliceOrg = await createOrg(alice.cookie, "Second booking organization");
  assert((await api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: secondAliceOrg, body: { name: "Wrong" } })).status === 429, "User switched organizations to bypass booking limit");
  await testDb.query("UPDATE app.booking_user_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE user_id = $1", [alice.id]);
  const afterUserReset = await api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: orgA, body: { name: "Dopo reset", durationMinutes: 30, priceCents: 1000 } });
  assert(afterUserReset.status === 201, "Expired user limit window did not reset");
  assert((await testDb.query("SELECT mutation_count FROM app.booking_user_limits WHERE user_id = $1", [alice.id])).rows[0].mutation_count === 1, "User limit reset did not start at one");
  await testDb.query("UPDATE app.booking_user_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours' WHERE user_id = $1", [alice.id]);
  const userPruned = spawnSync(process.execPath, [fileURLToPath(new URL("prune-booking-user-limits.mjs", import.meta.url))], {
    cwd, env: { ...process.env, DATABASE_URL: isolatedRuntimeUrl.toString() }, stdio: "ignore",
  });
  assert(!userPruned.error && userPruned.status === 0, "User counter pruning failed");
  assert((await testDb.query("SELECT count(*)::integer AS count FROM app.booking_user_limits WHERE user_id = $1", [alice.id])).rows[0].count === 0, "Expired user counter retained after pruning");

  const pastStart = new Date(Math.floor((Date.now() - 100 * 86_400_000) / 900_000) * 900_000);
  const expiredFixtures = [];
  for (const status of ["confirmed", "cancelled"]) {
    const customerName = `Storico ${status}`;
    const customerContact = `${status}@example.invalid`;
    const key = randomUUID();
    const appointmentId = (await testDb.query(`INSERT INTO app.appointments
      (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact,
       status, created_by_user_id, cancelled_at)
      VALUES ($1, $2, $3, $4, $4::timestamptz + INTERVAL '30 minutes', $5, $6, $7, $8,
        CASE WHEN $7::text = 'cancelled' THEN $4::timestamptz - INTERVAL '1 day' ELSE NULL END)
      RETURNING id`, [orgA, service.id, bookingStaff.id, pastStart, customerName, customerContact, status, alice.id])).rows[0].id;
    const fingerprint = createHash("sha256").update(JSON.stringify([
      service.id, bookingStaff.id, pastStart.toISOString(), customerName, customerContact,
    ])).digest("hex");
    await testDb.query(`INSERT INTO app.booking_idempotency
      (organization_id, actor_user_id, idempotency_key, payload_hash, appointment_id)
      VALUES ($1, $2, $3, $4, $5)`, [orgA, alice.id, key, fingerprint, appointmentId]);
    await testDb.query(`INSERT INTO app.outbox_events
      (organization_id, appointment_id, event_type, status, processed_at)
      VALUES ($1, $2, 'appointment.created', 'succeeded', CURRENT_TIMESTAMP)`, [orgA, appointmentId]);
    const body = { serviceId: service.id, staffId: bookingStaff.id, startsAt: pastStart.toISOString(),
      customer: { name: customerName, contact: customerContact }, confirmed: true };
    const beforeRemoval = await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body, idempotencyKey: key });
    const beforeBody = await beforeRemoval.json();
    assert(beforeRemoval.status === 200 && beforeBody.replayed === true && beforeBody.appointment.id === appointmentId,
      `Old ${status} idempotency replay was not returned before synthetic removal`);
    expiredFixtures.push({ appointmentId, key, body, status });
  }
  const otherTenantStaff = (await testDb.query(`INSERT INTO app.staff
    (organization_id, display_name, created_by_user_id) VALUES ($1, 'Other tenant', $2) RETURNING id`,
  [orgB, bob.id])).rows[0].id;
  await testDb.query("INSERT INTO app.staff_services (organization_id, staff_id, service_id) VALUES ($1, $2, $3)",
    [orgB, otherTenantStaff, otherService.id]);
  const otherTenantAppointment = (await testDb.query(`INSERT INTO app.appointments
    (organization_id, service_id, staff_id, starts_at, ends_at, customer_name, customer_contact, created_by_user_id)
    VALUES ($1, $2, $3, $4, $4::timestamptz + INTERVAL '20 minutes', 'Altro tenant', 'other@example.invalid', $5)
    RETURNING id`, [orgB, otherService.id, otherTenantStaff, pastStart, bob.id])).rows[0].id;
  await testDb.query("BEGIN");
  try {
    const ids = expiredFixtures.map((item) => item.appointmentId);
    await testDb.query("DELETE FROM app.outbox_events WHERE organization_id = $1 AND appointment_id = ANY($2::uuid[])", [orgA, ids]);
    await testDb.query("DELETE FROM app.booking_idempotency WHERE organization_id = $1 AND appointment_id = ANY($2::uuid[])", [orgA, ids]);
    await testDb.query("DELETE FROM app.appointments WHERE organization_id = $1 AND id = ANY($2::uuid[])", [orgA, ids]);
    await testDb.query("COMMIT");
  } catch (error) {
    await testDb.query("ROLLBACK");
    throw error;
  }
  for (const { appointmentId, key, body, status } of expiredFixtures) {
    const afterRemoval = await api(appointmentPath, { method: "POST", cookie: alice.cookie, org: orgA, body, idempotencyKey: key });
    assert(afterRemoval.status === 422 && (await afterRemoval.json()).code === "invalid_booking",
      `Old ${status} retry recreated a booking after synthetic removal`);
    assert((await testDb.query("SELECT count(*)::integer AS count FROM app.appointments WHERE organization_id = $1 AND id = $2", [orgA, appointmentId])).rows[0].count === 0,
      "Synthetic removal left an old booking");
    assert((await testDb.query("SELECT count(*)::integer AS count FROM app.booking_idempotency WHERE organization_id = $1 AND idempotency_key = $2", [orgA, key])).rows[0].count === 0,
      "Rejected old retry retained an idempotency reservation");
  }
  assert((await testDb.query("SELECT count(*)::integer AS count FROM app.appointments WHERE organization_id = $1 AND starts_at = $2 AND customer_name LIKE 'Storico %'", [orgA, pastStart])).rows[0].count === 0,
    "Old retry created a new appointment with a different ID");
  assert((await testDb.query("SELECT count(*)::integer AS count FROM app.appointments WHERE organization_id = $1 AND id = $2", [orgB, otherTenantAppointment])).rows[0].count === 1,
    "Synthetic removal changed the other tenant's booking");

  const expiryAppointment = removedContactAppointment;
  const expiredEvents = [];
  for (const [status, lockAge] of [["pending", null], ["processing", 6], ["processing", 0]]) {
    const event = (await testDb.query(`INSERT INTO app.outbox_events
      (organization_id, appointment_id, event_type, status, created_at, next_attempt_at, locked_at, attempt_count)
      VALUES ($1, $2, 'appointment.created', $3, CURRENT_TIMESTAMP - INTERVAL '24 hours',
        CURRENT_TIMESTAMP + INTERVAL '1 day',
        CASE WHEN $4::integer IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - ($4 * INTERVAL '1 minute') END, 1)
      RETURNING id`, [orgA, expiryAppointment, status, lockAge])).rows[0].id;
    expiredEvents.push(event);
  }
  const recentOtherEvent = (await testDb.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type, next_attempt_at)
    VALUES ($1, $2, 'appointment.created', CURRENT_TIMESTAMP + INTERVAL '1 day') RETURNING id`,
  [orgB, otherTenantAppointment])).rows[0].id;
  let expiryDeliveries = 0;
  mockEmailServer = createHttpServer((request, response) => {
    expiryDeliveries += 1;
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "unexpected-expiry-delivery" }));
  });
  const expiryPort = await freePort();
  await new Promise((resolve) => mockEmailServer.listen(expiryPort, "127.0.0.1", resolve));
  await runWorker(expiryPort);
  const expiredState = (await testDb.query(`SELECT id, status, last_error_code, locked_at, processed_at, attempt_count
    FROM app.outbox_events WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [orgA, expiredEvents])).rows;
  for (const id of expiredEvents.slice(0, 2)) {
    const row = expiredState.find((item) => item.id === id);
    assert(row.status === "failed" && row.last_error_code === "delivery_window_expired" && row.locked_at === null && row.processed_at && row.attempt_count === 1,
      "Expired pending or abandoned event did not settle without another attempt");
  }
  assert(expiredState.find((row) => row.id === expiredEvents[2]).status === "processing",
    "Expiry overwrote an active worker lease");
  await testDb.query("UPDATE app.outbox_events SET locked_at = CURRENT_TIMESTAMP - INTERVAL '6 minutes' WHERE organization_id = $1 AND id = $2", [orgA, expiredEvents[2]]);
  await runWorker(expiryPort);
  const recoveredExpiry = (await testDb.query("SELECT status, last_error_code FROM app.outbox_events WHERE organization_id = $1 AND id = $2", [orgA, expiredEvents[2]])).rows[0];
  assert(recoveredExpiry.status === "failed" && recoveredExpiry.last_error_code === "delivery_window_expired" && expiryDeliveries === 0,
    "Expired lease recovery sent email or failed to settle");
  assert((await testDb.query("SELECT status FROM app.outbox_events WHERE organization_id = $1 AND id = $2", [orgB, recentOtherEvent])).rows[0].status === "pending",
    "Expiry changed a recent scheduled event of the other tenant");
  await new Promise((resolve) => mockEmailServer.close(resolve));
  mockEmailServer = null;

  await testDb.query(`UPDATE app.outbox_events SET next_attempt_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
    WHERE organization_id = $1 AND id = $2`, [orgB, recentOtherEvent]);
  const queuedAfterStop = (await testDb.query(`INSERT INTO app.outbox_events
    (organization_id, appointment_id, event_type) VALUES ($1, $2, 'appointment.created') RETURNING id`,
  [orgB, otherTenantAppointment])).rows[0].id;
  let receiveDelivery;
  let releaseDelivery;
  const deliveryReceived = new Promise((resolve) => { receiveDelivery = resolve; });
  const deliveryReleased = new Promise((resolve) => { releaseDelivery = resolve; });
  const deliveredKeys = [];
  mockEmailServer = createHttpServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    deliveredKeys.push(request.headers["idempotency-key"]);
    receiveDelivery();
    await deliveryReleased;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "shutdown-delivery" }));
  });
  const stopPort = await freePort();
  await new Promise((resolve) => mockEmailServer.listen(stopPort, "127.0.0.1", resolve));

  async function within(promise, message) {
    return Promise.race([promise, delay(5000, undefined, { ref: false }).then(() => { throw new Error(message); })]);
  }

  const drainingWorker = startWorker(stopPort, ["--loop"], ["ignore", "pipe", "ignore"]);
  const drainExit = once(drainingWorker, "exit");
  let acknowledgeStop;
  const stopAcknowledged = new Promise((resolve) => { acknowledgeStop = resolve; });
  let drainLog = "";
  drainingWorker.stdout.on("data", (chunk) => {
    drainLog += chunk;
    if (drainLog.includes("Notification worker stopping")) acknowledgeStop();
  });
  try {
    await within(deliveryReceived, "Worker did not reach the provider before shutdown");
    assert(drainingWorker.kill("SIGTERM"), "Could not request worker shutdown");
    await within(stopAcknowledged, "Worker did not acknowledge SIGTERM");
    assert(drainingWorker.exitCode === null && drainingWorker.signalCode === null, "Worker exited before its delivery finished");
    releaseDelivery();
    const [code, signal] = await within(drainExit, "Worker did not exit after its delivery finished");
    assert(code === 0 && signal === null, "Worker did not shut down cleanly after delivery");
  } finally {
    releaseDelivery();
    if (drainingWorker.exitCode === null && drainingWorker.signalCode === null) drainingWorker.kill("SIGKILL");
    await drainExit;
  }
  const stoppedDelivery = (await testDb.query(`SELECT status, external_id, locked_at, processed_at FROM app.outbox_events
    WHERE organization_id = $1 AND id = $2`, [orgB, recentOtherEvent])).rows[0];
  assert(stoppedDelivery.status === "succeeded" && stoppedDelivery.external_id === "shutdown-delivery" &&
    stoppedDelivery.locked_at === null && stoppedDelivery.processed_at, "Worker exited without persisting the in-flight result");
  const stillQueued = (await testDb.query(`SELECT status, attempt_count FROM app.outbox_events
    WHERE organization_id = $1 AND id = $2`, [orgB, queuedAfterStop])).rows[0];
  assert(stillQueued.status === "pending" && stillQueued.attempt_count === 0 &&
    deliveredKeys.length === 1 && deliveredKeys[0] === recentOtherEvent, "Worker claimed another event after SIGTERM");

  await testDb.query(`UPDATE app.outbox_events SET next_attempt_at = CURRENT_TIMESTAMP + INTERVAL '1 hour'
    WHERE organization_id = $1 AND id = $2`, [orgB, queuedAfterStop]);
  const idleWorker = startWorker(stopPort, ["--loop"]);
  const idleExit = once(idleWorker, "exit");
  try {
    let polling = false;
    const deadline = Date.now() + 5000;
    while (!polling && Date.now() < deadline) {
      ({ rows: [{ polling }] } = await testDb.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'omnidesk-notifications'
          AND state = 'idle' AND query LIKE '%FROM next WHERE e.id = next.id%') AS polling`));
      if (!polling) await delay(50);
    }
    assert(polling, "Idle worker did not reach its polling wait");
    assert(idleWorker.kill("SIGTERM"), "Could not stop idle worker");
    const [code, signal] = await within(idleExit, "Idle worker waited out the polling delay after SIGTERM");
    assert(code === 0 && signal === null && deliveredKeys.length === 1, "Idle worker did not stop cleanly");
  } finally {
    if (idleWorker.exitCode === null && idleWorker.signalCode === null) idleWorker.kill("SIGKILL");
    await idleExit;
  }
  await new Promise((resolve) => mockEmailServer.close(resolve));
  mockEmailServer = null;

  const membersPath = "/api/v1/organizations/current/memberships";
  assert((await api(membersPath, { method: "POST", cookie: alice.cookie, org: orgA, body: { userId: bob.id, role: "admin" } })).status === 201,
    "Owner could not add the test Booking admin");
  const setAccess = (body) => api(`${membersPath}/${bob.id}`, { method: "PATCH", cookie: alice.cookie, org: orgA, body });
  async function adminLink() {
    const response = await api(linkPath, { method: "POST", cookie: bob.cookie, org: orgA });
    assert(response.status === 201, "Active admin could not issue a Booking link");
    return (await response.json()).link;
  }
  const firstAdminLink = await adminLink();
  const tokenAvailability = (token) => api(publicAvailability.replace(link.token, token));
  assert((await tokenAvailability(firstAdminLink.token)).status === 200, "Active admin's Booking link did not work");
  assert((await setAccess({ action: "change_role", role: "member", expectedVersion: 1 })).status === 200, "Booking admin demotion failed");
  assert((await tokenAvailability(firstAdminLink.token)).status === 404, "Demoted admin's Booking link still worked");
  assert((await api(linkPath, { method: "POST", cookie: bob.cookie, org: orgA })).status === 403, "Demoted admin issued a link");
  assert((await setAccess({ action: "change_role", role: "admin", expectedVersion: 2 })).status === 200, "Booking admin promotion failed");
  assert((await tokenAvailability(firstAdminLink.token)).status === 404, "Promotion reopened an old Booking link");
  const secondAdminLink = await adminLink();

  async function waitForBlockedQuery(prefix, message) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await testDb.query("SELECT pg_stat_clear_snapshot()");
      const { rows: [{ waiting }] } = await testDb.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND starts_with(ltrim(query), $1)
      ) AS waiting`, [prefix]);
      if (waiting) return;
      await delay(25);
    }
    throw new Error(message);
  }
  await testDb.query("BEGIN");
  let revocation;
  let racingLink;
  try {
    // Hold the existing link so revocation pauses after locking the membership.
    await testDb.query("SELECT id FROM app.public_booking_links WHERE organization_id = $1 AND id = $2 FOR UPDATE",
      [orgA, secondAdminLink.id]);
    revocation = api(`${membersPath}/${bob.id}`, { method: "PATCH", cookie: alice.cookie, org: orgA,
      body: { action: "revoke", expectedVersion: 3 } });
    await waitForBlockedQuery("UPDATE app.public_booking_links SET revoked_at", "Revocation did not wait for the existing Booking link");
    racingLink = api(linkPath, { method: "POST", cookie: bob.cookie, org: orgA });
    await waitForBlockedQuery("INSERT INTO app.public_booking_links", "Link creation did not wait for revocation");
  } finally {
    await testDb.query("ROLLBACK");
  }
  const [revocationResult, racingLinkResult] = await Promise.all([revocation, racingLink]);
  assert(revocationResult.status === 200, "Booking admin revocation failed");
  assert(racingLinkResult.status === 403, "Concurrent link issuance bypassed revocation after passing the initial role check");
  assert((await tokenAvailability(secondAdminLink.token)).status === 404, "Revoked admin's Booking link still worked");
  const revokedLinks = await testDb.query(`SELECT count(*)::integer AS count FROM app.public_booking_links
    WHERE organization_id = $1 AND created_by_user_id = $2 AND revoked_at IS NOT NULL`, [orgA, bob.id]);
  assert(revokedLinks.rows[0].count === 2, "Booking links did not persist as revoked");
  assert((await api(linkPath, { cookie: bob.cookie, org: orgB })).status === 200, "Booking revocation affected another tenant");

  // RLS changes only this disposable database after the application and worker checks.
  await verifyAppointmentRowSecurity([orgA, orgB]);
  console.log("Booking integration: lifecycle, public link, limits, restricted worker, tenant denials and PostgreSQL row security rehearsal passed");
} finally {
  if (mockEmailServer) await new Promise((resolve) => mockEmailServer.close(resolve));
  if (server && server.exitCode === null) { server.kill("SIGTERM"); await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(5000)]); }
  await runtimeDb.end().catch(() => undefined);
  await workerDb.end().catch(() => undefined);
  await testDb.end().catch(() => undefined);
  if (connected) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  if (workerLoginCreated) await admin.query(`DROP ROLE "${workerLogin}"`);
  if (workerRoleCreated) await admin.query(`DROP ROLE "${workerRole}"`);
  for (const login of tenantReaderLogins) await admin.query(`DROP ROLE "${login}"`);
  await admin.end().catch(() => undefined);
}
