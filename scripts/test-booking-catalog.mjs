import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
const testDb = new pg.Client({ connectionString: isolatedAdminUrl.toString() });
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
  await testDb.connect();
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
  const api = (path, { method = "GET", cookie, org, body, idempotencyKey } = {}) => fetch(`${origin}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(org ? { "x-organization-id": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}), ...(method === "GET" ? {} : { origin }) },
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
  const appointmentPage = await api(`/dashboard/booking/appointments?org=${orgA}`, { cookie: alice.cookie });
  assert(appointmentPage.status === 200 && (await appointmentPage.text()).includes("Cliente test"), "Owner appointment page missing confirmed booking");
  const deniedAppointmentPage = await api(`/dashboard/booking/appointments?org=${orgA}`, { cookie: bob.cookie });
  assert(!(await deniedAppointmentPage.text()).includes("Cliente test"), "Cross-tenant appointment page leaked customer data");
  console.log("Booking integration: catalog, local-day slots, closures, concurrent booking, idempotency, outbox and tenant/role denial passed");
} finally {
  if (server && server.exitCode === null) { server.kill("SIGTERM"); await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(5000)]); }
  await runtimeDb.end().catch(() => undefined);
  await testDb.end().catch(() => undefined);
  if (connected) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
