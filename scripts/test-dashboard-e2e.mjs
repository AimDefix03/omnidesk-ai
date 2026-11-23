import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import pg from "pg";

const adminDatabaseUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;
if (!adminDatabaseUrl || !runtimeDatabaseUrl) throw new Error("Both database URLs are required");

const databaseName = `omnidesk_dashboard_test_${randomBytes(6).toString("hex")}`;
const testAdminUrl = new URL(adminDatabaseUrl);
testAdminUrl.pathname = `/${databaseName}`;
const testRuntimeUrl = new URL(runtimeDatabaseUrl);
testRuntimeUrl.pathname = `/${databaseName}`;
const admin = new pg.Client({ connectionString: adminDatabaseUrl });
const testDb = new pg.Client({ connectionString: testAdminUrl.toString() });
const cwd = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const bookingProxySecret = randomBytes(32).toString("hex");
const bookingIpHashKey = randomBytes(32).toString("hex");
let adminConnected = false;
let server;
let browser;
let provider;
let chatDay = "";
let providerCalls = 0;

async function freePort() {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

async function assertAccessible(page, label) {
  await page.waitForFunction(() => document.title.trim().length > 0);
  const report = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  if (report.violations.length) {
    throw new Error(`${label} accessibility violations: ${report.violations.map((item) => item.id).join(", ")}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await testDb.connect();
  const migrated = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd,
    env: { ...process.env, DATABASE_URL: testAdminUrl.toString() },
    stdio: "ignore",
  });
  if (migrated.error || migrated.status !== 0) throw new Error("Could not migrate test database");

  const providerPort = await freePort();
  provider = createHttpServer(async (request, response) => {
    providerCalls += 1;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert(request.url === "/v1/responses" && input.tool_choice === "required" && chatDay,
      "Unexpected provider request in dashboard test");
    const question = input.input.find((item) => item.role === "user")?.content;
    const clarify = question === "Vorrei prenotare";
    const help = question === "Tema senza risposta";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ output: [{ type: "function_call", name: clarify ? "clarify_booking_request" : help ? "lookup_business_info" : "find_available_slots", call_id: "dashboard_call",
      arguments: clarify || help ? "{}" : JSON.stringify({ serviceName: "Taglio prova", day: chatDay }) }], usage: { input_tokens: 10, output_tokens: 5 } }));
  });
  await new Promise((resolve) => provider.listen(providerPort, "127.0.0.1", resolve));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: testRuntimeUrl.toString(),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: origin,
      AUTH_VERIFICATION_MODE: "off",
      AUTH_RATE_LIMIT_ENABLED: "false",
      OPENAI_API_KEY: "test-only-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
      OPENAI_MODEL: "gpt-6-luna",
      PUBLIC_BOOKING_ENABLED: "true",
      PUBLIC_BOOKING_PROXY_SECRET: bookingProxySecret,
      PUBLIC_BOOKING_IP_HASH_KEY: bookingIpHashKey,
    },
    stdio: "ignore",
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js server exited before becoming ready");
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok) {
        ready = true;
        break;
      }
    } catch {
      // Server is still starting.
    }
    await delay(250);
  }
  if (!ready) throw new Error("Next.js server did not become ready");

  async function signUp(label) {
    const email = `${label.toLowerCase().replaceAll(" ", "-")}-${randomBytes(6).toString("hex")}@example.invalid`;
    const password = randomBytes(18).toString("base64url");
    const response = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email, password, name: label }),
    });
    assert(response.ok, `${label} sign-up failed: HTTP ${response.status} ${await response.text()}`);
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    return { email, password, cookie };
  }

  async function createOrg(cookie, name) {
    const response = await fetch(`${origin}/api/v1/organizations`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify({ name, timeZone: "Europe/Rome" }),
    });
    assert(response.status === 201, `${name} creation failed: HTTP ${response.status}`);
    return (await response.json()).organization;
  }

  const alice = await signUp("Alice Test");
  const firstOrg = await createOrg(alice.cookie, "Barberia Centro");
  const secondOrg = await createOrg(alice.cookie, "Studio Nord");

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${origin}/dashboard`);
  await page.waitForURL(`${origin}/sign-in`);
  assert(await page.getByRole("heading", { name: "Il tuo spazio operativo, senza rumore." }).isVisible(), "Sign-in screen missing");
  await assertAccessible(page, "sign-in");

  await page.getByRole("button", { name: "Crea account", exact: true }).first().click();
  await page.getByLabel("Nome", { exact: true }).fill("Prova");
  await page.getByLabel("Email").fill("utente@prova");
  await page.getByLabel("Password").fill("password-di-test-123");
  await page.getByRole("button", { name: "Crea account", exact: true }).last().click();
  await page.getByText("Inserisci un indirizzo email completo", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Accedi", exact: true }).click();

  const fresh = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const freshPage = await fresh.newPage();
  await freshPage.goto(`${origin}/sign-in`);
  await freshPage.getByRole("button", { name: "Crea account", exact: true }).first().click();
  await freshPage.getByLabel("Nome", { exact: true }).fill("Carla Test");
  await freshPage.getByLabel("Email").fill(`carla-${randomBytes(6).toString("hex")}@example.invalid`);
  await freshPage.getByLabel("Password").fill(randomBytes(18).toString("base64url"));
  const freshSignUpResponse = freshPage.waitForResponse((response) => response.url().endsWith("/api/auth/sign-up/email"));
  await freshPage.getByRole("button", { name: "Crea account", exact: true }).last().click();
  const signUpResult = await freshSignUpResponse;
  assert(signUpResult.ok(), `Fresh account sign-up failed: HTTP ${signUpResult.status()} ${await signUpResult.text()}`);
  await freshPage.waitForURL(`${origin}/dashboard`);
  await freshPage.getByRole("heading", { name: "Nessuna organizzazione ancora" }).waitFor();
  assert(await freshPage.getByRole("heading", { name: "Nessuna organizzazione ancora" }).isVisible(), "Empty state missing");
  await assertAccessible(freshPage, "empty dashboard");
  await freshPage.getByLabel("Nome organizzazione").fill("Nuova organizzazione");
  await freshPage.getByRole("button", { name: "Crea organizzazione" }).click();
  await freshPage.waitForURL(/org=/);
  await freshPage.getByRole("heading", { name: "Nuova organizzazione" }).waitFor();
  assert(await freshPage.getByRole("heading", { name: "Nuova organizzazione" }).isVisible(), "Empty-state action failed");
  const otherOrg = { id: new URL(freshPage.url()).searchParams.get("org") };
  assert(otherOrg.id, "Fresh organization selector missing");

  await page.getByLabel("Email").fill(alice.email);
  await page.getByLabel("Password").fill(alice.password);
  await page.getByRole("button", { name: "Accedi alla dashboard" }).click();
  await page.waitForURL(`${origin}/dashboard`);
  await page.getByRole("heading", { name: firstOrg.name }).waitFor();
  assert(await page.getByRole("heading", { name: firstOrg.name }).isVisible(), `First tenant not selected: ${await page.locator("body").innerText()}`);

  await page.getByLabel("Cambia organizzazione").selectOption(secondOrg.id);
  await page.getByRole("button", { name: "Apri", exact: true }).click();
  await page.waitForURL(new RegExp(`org=${secondOrg.id}`));
  await page.getByRole("heading", { name: secondOrg.name }).waitFor();
  assert(await page.getByRole("heading", { name: secondOrg.name }).isVisible(), "Tenant switch failed");
  assert(await page.getByRole("link", { name: "Apri il catalogo" }).count() > 0, "Booking catalog link missing");
  await assertAccessible(page, "dashboard desktop");
  await page.screenshot({ path: "/tmp/omnidesk-dashboard-desktop.png", fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.getByRole("heading", { name: secondOrg.name }).isVisible(), "Mobile dashboard missing tenant");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert(!overflow, "Mobile dashboard has horizontal overflow");
  await assertAccessible(page, "dashboard mobile");
  await page.screenshot({ path: "/tmp/omnidesk-dashboard-mobile.png", fullPage: true });

  await page.getByRole("link", { name: "Apri il catalogo" }).click();
  await page.waitForURL(/\/dashboard\/booking\?/);
  await page.getByRole("heading", { name: "Servizi e orari" }).waitFor();
  assert(await page.getByText("Nessun servizio configurato.").isVisible(), "Booking empty state missing");
  assert(!await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), "Mobile booking catalog has horizontal overflow");
  await assertAccessible(page, "booking catalog mobile");
  await page.locator('input[name="name"]').fill("Taglio prova");
  await page.locator('input[name="price"]').fill("18.50");
  await page.getByRole("button", { name: "Aggiungi servizio" }).click();
  await page.getByText("Taglio prova").waitFor();
  await page.locator('input[name="displayName"]').fill("Giulia prova");
  await page.getByRole("button", { name: "Aggiungi persona" }).click();
  await page.getByText("Giulia prova").first().waitFor();
  await page.getByRole("button", { name: "Assegna servizio" }).click();
  await page.getByRole("button", { name: "Aggiungi orario" }).click();
  await page.getByText("Lunedì · 09:00–17:00").waitFor();
  await assertAccessible(page, "booking catalog configured mobile");

  await page.getByRole("link", { name: "Disponibilità e appuntamenti" }).click();
  await page.waitForURL(/\/dashboard\/booking\/appointments\?/);
  let monday = "";
  for (let offset = 7; offset < 15; offset += 1) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(Date.now() + offset * 86_400_000)).map((part) => [part.type, part.value]));
    if (parts.weekday === "Monday") { monday = `${parts.year}-${parts.month}-${parts.day}`; break; }
  }
  assert(monday, "Future Monday not found");
  await page.locator('input[type="date"]').fill(monday);
  await page.getByRole("button", { name: "Trova orari" }).click();
  await page.locator(".slot-button").first().waitFor();
  await page.locator(".slot-button").first().click();
  await page.locator('input[name="customerName"]').fill("Cliente browser test");
  await page.locator('input[name="customerContact"]').fill("browser@example.invalid");
  await page.locator('input[name="confirmed"]').check();
  await page.getByRole("button", { name: "Conferma prenotazione" }).click();
  await page.getByRole("status").getByText("Appuntamento confermato nel database", { exact: false }).waitFor();
  await assertAccessible(page, "booking appointment confirmed mobile");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Annulla", exact: true }).click();
  await page.getByRole("status").getByText("Appuntamento annullato nel database.").waitFor();
  chatDay = monday;
  await page.goto(`${origin}/dashboard/ai?org=${secondOrg.id}`);
  await page.getByRole("heading", { name: "Assistente informativo" }).waitFor();
  await page.getByRole("textbox", { name: "Domanda" }).fill("Tema senza risposta");
  await page.getByRole("button", { name: "Chiedi all’assistente" }).click();
  await page.getByRole("button", { name: "Chiedi supporto al team" }).waitFor();
  await page.getByRole("button", { name: "Chiedi supporto al team" }).click();
  await page.getByRole("status").getByText("Richiesta registrata", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Segui lo stato" }).click();
  await page.getByRole("heading", { name: "Le mie richieste" }).waitFor();
  await page.getByText("Aperta", { exact: true }).waitFor();
  assert((await testDb.query("SELECT count(*)::int AS count FROM app.ai_help_requests WHERE organization_id = $1 AND status = 'open'", [secondOrg.id])).rows[0].count === 1,
    "Support request was not saved in the tenant");
  await page.goto(`${origin}/dashboard/ai?org=${secondOrg.id}`);
  await page.getByRole("link", { name: "Richieste di supporto (1)" }).waitFor();
  await page.goto(`${origin}/dashboard?org=${secondOrg.id}`);
  await page.getByText("1 richiesta aperta.").waitFor();
  await page.getByRole("link", { name: "Apri le richieste" }).click();
  await page.getByRole("heading", { name: "Richieste di supporto" }).waitFor();
  await page.getByText(alice.email).waitFor();
  await page.getByText("Motivo: Informazioni mancanti").waitFor();
  await page.getByRole("button", { name: "Segna come gestita" }).click();
  await page.getByText("Nessuna richiesta aperta.").waitFor();
  await page.goto(`${origin}/dashboard?org=${secondOrg.id}`);
  await page.getByText("Nessuna richiesta aperta.").waitFor();
  await page.goto(`${origin}/dashboard/ai/my-help?org=${secondOrg.id}`);
  await page.getByText("Gestita", { exact: true }).waitFor();
  const requester = await testDb.query('SELECT id FROM public."user" WHERE email = $1', [alice.email]);
  assert(requester.rows.length === 1, "Support pagination fixture user missing");
  await testDb.query(`WITH audits AS (
    INSERT INTO app.ai_request_audit
      (id, organization_id, user_id, model, status, help_available, help_reason, created_at, completed_at)
    SELECT pg_catalog.gen_random_uuid(), $1, $2, 'test', 'succeeded', true, 'previous_request',
      CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP - INTERVAL '1 day'
      FROM generate_series(1, 21)
    RETURNING id, organization_id, user_id, created_at
  ) INSERT INTO app.ai_help_requests (organization_id, requester_user_id, ai_request_id, created_at)
    SELECT organization_id, user_id, id, created_at FROM audits`, [secondOrg.id, requester.rows[0].id]);
  await page.goto(`${origin}/dashboard/ai/help?org=${secondOrg.id}`);
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Richieste aperte"] li').length === 20);
  await page.getByRole("link", { name: "Richieste precedenti" }).click();
  await page.waitForURL(/before=/);
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Richieste aperte"] li').length === 1);
  await page.getByRole("link", { name: "Torna alle più recenti" }).click();
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Richieste aperte"] li').length === 20);
  await page.goto(`${origin}/dashboard/ai/my-help?org=${secondOrg.id}`);
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Stato delle mie richieste"] li').length === 20);
  await page.getByRole("link", { name: "Richieste precedenti" }).click();
  await page.waitForURL(/before=/);
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Stato delle mie richieste"] li').length === 2);
  await page.getByRole("link", { name: "Torna alle più recenti" }).click();
  await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Stato delle mie richieste"] li').length === 20);
  await page.goto(`${origin}/dashboard/ai?org=${secondOrg.id}`);
  await page.getByRole("textbox", { name: "Domanda" }).fill("Vorrei prenotare");
  await page.getByRole("button", { name: "Chiedi all’assistente" }).click();
  await page.getByText("Per cercare uno slot, indica il nome esatto", { exact: false }).waitFor();
  assert(await page.getByRole("heading", { name: "Prenota uno slot" }).count() === 0,
    "Incomplete booking request showed a confirmation form");
  await page.getByRole("textbox", { name: "Domanda" }).fill(`Slot Taglio prova ${monday}`);
  await page.getByRole("button", { name: "Chiedi all’assistente" }).click();
  await page.getByRole("heading", { name: "Prenota uno slot" }).waitFor();
  assert(providerCalls === 3, "Chat help, clarification or availability made an unexpected provider call");
  await assertAccessible(page, "chat booking form mobile");
  await page.getByLabel("Nome cliente").fill("Cliente dalla chat");
  await page.getByLabel("Contatto cliente").fill("chat-browser@example.invalid");
  await page.getByRole("button", { name: "Conferma prenotazione" }).click();
  await page.getByRole("status").getByText("Prenotazione confermata", { exact: false }).waitFor();
  const chatBooking = await testDb.query("SELECT count(*)::int AS count FROM app.appointments WHERE organization_id = $1 AND customer_name = $2 AND status = 'confirmed'", [secondOrg.id, "Cliente dalla chat"]);
  assert(chatBooking.rows[0].count === 1, "Chat booking was not confirmed in the database");
  await assertAccessible(page, "chat booking confirmed mobile");
  await page.goto(`${origin}/dashboard/booking/appointments?org=${secondOrg.id}`);
  await page.getByRole("heading", { name: "Disponibilità e appuntamenti" }).waitFor();
  await page.getByRole("button", { name: "Crea link" }).click();
  const publicUrl = await page.getByLabel("Conserva e condividi questo link").inputValue();
  assert(publicUrl.startsWith(`${origin}/book/`), "Public booking link not shown");
  const publicContext = await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { "x-booking-proxy-secret": bookingProxySecret, "x-booking-client-ip": "203.0.113.24" } });
  const publicPage = await publicContext.newPage();
  await publicPage.goto(publicUrl);
  await publicPage.getByRole("heading", { name: secondOrg.name }).waitFor();
  await publicPage.locator('input[type="date"]').fill(monday);
  await publicPage.getByRole("button", { name: "Cerca orari" }).click();
  await publicPage.locator(".slot-button").first().click();
  await publicPage.locator('input[name="name"]').fill("Cliente pubblico browser");
  await publicPage.locator('input[name="contact"]').fill("public-browser@example.invalid");
  await publicPage.getByRole("checkbox", { name: "Confermo l’appuntamento selezionato", exact: true }).check();
  await publicPage.getByRole("button", { name: "Conferma prenotazione" }).click();
  await publicPage.getByRole("status").getByText("Prenotazione confermata", { exact: false }).waitFor();
  await assertAccessible(publicPage, "public booking mobile");
  const revokeResponse = page.waitForResponse((response) => response.request().method() === "DELETE" && response.url().includes("/api/v1/booking/public-links/"));
  await page.getByRole("button", { name: "Revoca" }).click();
  assert((await revokeResponse).status() === 200, "Link revocation API failed");
  const activeLink = await testDb.query("SELECT count(*)::int AS count FROM app.public_booking_links WHERE organization_id = $1 AND revoked_at IS NULL", [secondOrg.id]);
  assert(activeLink.rows[0].count === 0, "Link revocation did not reach the database");
  const freshRevokedPage = await publicContext.newPage();
  const freshResponse = await freshRevokedPage.goto(`${publicUrl}?check=revoked`);
  assert(freshResponse.status() === 404, `Revoked public link still served: HTTP ${freshResponse.status()}`);
  await publicContext.close();

  await page.goto(`${origin}/dashboard?org=${otherOrg.id}`);
  await page.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
  assert(await page.getByRole("heading", { name: "Non troviamo questo workspace." }).isVisible(), "Cross-tenant dashboard was not denied");
  await page.goto(`${origin}/dashboard?org=${secondOrg.id}`);
  await page.getByRole("button", { name: "Esci" }).click();
  await page.waitForURL(`${origin}/sign-in`);
  await page.goto(`${origin}/dashboard`);
  await page.waitForURL(`${origin}/sign-in`);

  console.log("Dashboard e2e: login, tenant switch/deny, empty state, logout, mobile and axe passed");
} finally {
  await browser?.close().catch(() => undefined);
  if (provider) await new Promise((resolve) => provider.close(resolve));
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(5000)]);
  }
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
