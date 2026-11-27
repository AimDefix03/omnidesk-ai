import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
let latestTools = [];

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

async function verifyTeam(ownerPage, recipient, organization, origin) {
  const dashboard = `${origin}/dashboard?org=${organization.id}`;
  await ownerPage.goto(dashboard);
  await ownerPage.getByRole("link", { name: "Apri il team" }).click();
  await ownerPage.getByRole("heading", { name: "Team", exact: true }).waitFor();
  await ownerPage.getByLabel("Email del destinatario").fill(recipient.email);
  await ownerPage.getByRole("button", { name: "Crea invito" }).click();
  await ownerPage.getByText("Invito creato.", { exact: false }).waitFor();
  const link = new URL(await ownerPage.getByLabel("Link di invito").inputValue());
  assert(link.origin === origin && link.pathname === "/join" && !link.search && /^[A-Za-z0-9_-]{43}$/.test(link.hash.slice(1)),
    "Team link did not place the token in the fragment");
  await assertAccessible(ownerPage, "team mobile");
  assert(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Mobile team page has horizontal overflow");

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const invitePage = await context.newPage();
    let tokenInRequestUrl = false;
    invitePage.on("request", (request) => {
      if (request.url().split("#")[0].includes(link.hash.slice(1))) tokenInRequestUrl = true;
    });
    const join = await invitePage.goto(link.toString());
    assert(join?.ok() && join.headers()["referrer-policy"] === "no-referrer" && join.headers()["cache-control"]?.includes("no-store"),
      "Invitation landing lacks private cache or referrer headers");
    await invitePage.getByRole("heading", { name: "Invito al team" }).waitFor();
    await assertAccessible(invitePage, "invitation sign-in mobile");
    await invitePage.getByLabel("Email", { exact: true }).fill(recipient.email);
    await invitePage.getByLabel("Password", { exact: true }).fill(recipient.password);
    await invitePage.getByRole("button", { name: "Accedi per accettare" }).click();
    await invitePage.getByRole("heading", { name: "Accetta l’invito" }).waitFor();
    assert(new URL(invitePage.url()).hash === link.hash, "Sign-in lost the invite fragment");
    await invitePage.getByRole("button", { name: "Entra nell’organizzazione" }).click();
    await invitePage.waitForURL(dashboard);
    await invitePage.getByRole("heading", { name: organization.name }).waitFor();
    assert(!new URL(invitePage.url()).hash && !tokenInRequestUrl, "The invitation token appeared in a request URL or the workspace");
    assert(await invitePage.getByRole("link", { name: "Apri il team" }).count() === 0, "Member saw team management navigation");
    assert(await invitePage.getByRole("link", { name: "Apri impostazioni" }).count() === 0, "Member saw workspace settings navigation");
    await ownerPage.reload();
    const memberRow = ownerPage.getByRole("region", { name: "Membri", exact: true })
      .locator("li").filter({ hasText: "Eva Invito" });
    await memberRow.getByLabel("Ruolo").selectOption("admin");
    await memberRow.getByRole("button", { name: "Salva ruolo" }).click();
    await memberRow.getByText("Accesso aggiornato.").waitFor();
    const headers = { "x-organization-id": organization.id };
    assert((await invitePage.request.get(`${origin}/api/v1/organizations/current/memberships`, { headers })).ok(),
      "The existing session did not get the new privileges");
    await assertAccessible(ownerPage, "team member management mobile");
    ownerPage.once("dialog", (dialog) => dialog.accept());
    await memberRow.getByRole("button", { name: "Revoca accesso" }).click();
    await memberRow.getByText("Accesso revocato", { exact: true }).waitFor();
    assert((await invitePage.request.get(`${origin}/api/v1/inventory/products`, { headers })).status() === 404,
      "The revoked session could still read workspace inventory");
    await invitePage.goto(dashboard);
    await invitePage.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
    assert(await invitePage.getByRole("heading", { name: organization.name }).count() === 0, "Revoked dashboard revealed the workspace name");
  } finally {
    await context.close();
  }

  await ownerPage.reload();
  await ownerPage.getByRole("region", { name: "Membri", exact: true }).getByText("Eva Invito", { exact: true }).waitFor();
  const inviteRow = ownerPage.locator(".operational-list li").filter({ hasText: recipient.email });
  await inviteRow.getByText("Membro · Accettato").waitFor();
  assert(await ownerPage.getByLabel("Link di invito").count() === 0, "The original invitation token could be reread");
}

async function verifyWorkspaceSettings(ownerPage, organization, origin) {
  await ownerPage.goto(`${origin}/dashboard?org=${organization.id}`);
  await ownerPage.getByRole("link", { name: "Apri impostazioni" }).click();
  await ownerPage.getByRole("heading", { name: "Impostazioni workspace" }).waitFor();
  const name = ownerPage.getByLabel("Nome organizzazione", { exact: true });
  const zone = ownerPage.getByLabel("Fuso orario IANA", { exact: true });
  assert(await name.inputValue() === organization.name && await zone.isEditable(), "New workspace settings were not editable");
  await name.fill("Barberia aggiornata");
  await zone.fill("Europe/Paris");
  await ownerPage.getByRole("button", { name: "Salva impostazioni" }).click();
  await ownerPage.getByText("Impostazioni salvate.").waitFor();
  await ownerPage.getByText("Barberia aggiornata", { exact: true }).waitFor();
  await assertAccessible(ownerPage, "workspace settings mobile");

  const path = origin + "/api/v1/organizations/current/settings";
  const headers = { origin, "x-organization-id": organization.id };
  const { settings } = await (await ownerPage.request.get(path, { headers })).json();
  assert(settings.timeZone === "Europe/Paris", "Workspace time zone did not persist after the browser update");
  const secondTab = await ownerPage.request.patch(path, {
    headers, data: { name: "Aggiornamento da un’altra scheda", timeZone: settings.timeZone, expectedVersion: settings.version },
  });
  assert(secondTab.ok(), "Could not model an update from a second tab");
  await name.fill("Modifica obsoleta");
  await ownerPage.getByRole("button", { name: "Salva impostazioni" }).click();
  await ownerPage.getByRole("alert").getByText("Le impostazioni sono cambiate.", { exact: false }).waitFor();
  await ownerPage.getByRole("button", { name: "Ricarica impostazioni" }).click();
  await ownerPage.getByText("Aggiornamento da un’altra scheda", { exact: true }).waitFor();
  assert(await name.inputValue() === "Aggiornamento da un’altra scheda", "Reload did not replace the stale workspace form");

  const service = await ownerPage.request.post(origin + "/api/v1/booking/services", {
    headers, data: { name: "Primo servizio", durationMinutes: 30, priceCents: 2000 },
  });
  assert(service.status() === 201, "Could not create the first booking service");
  await ownerPage.reload();
  await ownerPage.getByText("Il fuso è bloccato", { exact: false }).waitFor();
  assert(await zone.inputValue() === "Europe/Paris" && !await zone.isEditable() && await name.isEditable(),
    "Workspace settings did not preserve the locked zone");
}

async function verifyWorkspaceModules(ownerPage, organizationId, origin) {
  const overview = `${origin}/dashboard?org=${organizationId}`;
  const settingsPage = `${origin}/dashboard/settings?org=${organizationId}`;
  const headers = { origin, "x-organization-id": organizationId };
  const products = () => ownerPage.request.get(origin + "/api/v1/inventory/products", { headers });
  const before = (await (await products()).json()).products;
  assert(before.length > 0, "Module resume test requires existing inventory");
  const ask = (question) => ownerPage.request.post(origin + "/api/v1/ai/chat", { headers, data: { question } });
  const checkbox = (name) => ownerPage.getByRole("checkbox", { name, exact: true });
  const save = async () => {
    const response = ownerPage.waitForResponse((entry) =>
      entry.url().endsWith("/organizations/current/settings") && entry.request().method() === "PATCH");
    await ownerPage.getByRole("button", { name: "Salva impostazioni" }).click();
    assert((await response).status() === 200, "Workspace modules were not saved");
    await ownerPage.getByText("Impostazioni salvate.").waitFor();
  };

  await ownerPage.goto(settingsPage);
  for (const name of ["Booking", "Inventario", "Informazioni aziendali"]) await checkbox(name).uncheck();
  await save();
  const savedModules = await ownerPage.request.get(origin + "/api/v1/organizations/current/settings", { headers });
  assert(savedModules.ok() && (await savedModules.json()).settings.enabledModules.join(",") === "assistant",
    "Workspace persisted the wrong enabled modules");
  await ownerPage.getByText("Booking è sospeso.", { exact: false }).waitFor();
  assert(await ownerPage.getByRole("button", { name: "Crea link" }).count() === 0, "Paused settings offered link creation");
  await ownerPage.goto(overview);
  await ownerPage.getByRole("link", { name: "Prova l’assistente", exact: true }).waitFor();
  assert(await ownerPage.getByRole("link", { name: "Apri inventario" }).count() === 0, "Paused inventory appeared in the overview");
  assert(await ownerPage.getByRole("link", { name: "Apri il catalogo" }).count() === 0, "Paused booking appeared in the overview");
  assert(await ownerPage.getByRole("link", { name: "Apri le fonti" }).count() === 0, "Paused knowledge appeared in the overview");
  assert((await products()).status() === 403, "Direct API access ignored the paused inventory module");
  const analytics = `${origin}/dashboard/analytics?org=${organizationId}`;
  await ownerPage.goto(analytics);
  await ownerPage.getByText("Le statistiche sono disponibili quando è attivo", { exact: false }).waitFor();
  assert(await ownerPage.getByRole("region").count() === 0, "Paused modules still exposed metrics");
  await ownerPage.goto(`${origin}/dashboard/inventory?org=${organizationId}`);
  await ownerPage.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
  const callsBefore = providerCalls;
  const fallback = await ask("Che cosa è attivo in questo workspace?");
  assert(fallback.ok() && (await fallback.json()).answer.includes("Nessun modulo dati è attivo") && providerCalls === callsBefore,
    "Assistant with no data modules did not return a local fallback");

  await ownerPage.goto(settingsPage);
  await checkbox("Informazioni aziendali").check();
  await save();
  const forbiddenTool = await ask("Giacenza MIX-7?");
  assert(forbiddenTool.status() === 502 && (await forbiddenTool.json()).code === "ai_invalid_tool_call" &&
    latestTools.join(",") === "lookup_business_info", "Assistant exposed or executed a tool from a disabled module");

  await checkbox("Assistente AI").uncheck();
  await save();
  const assistantOff = await ask("Giacenza MIX-7?");
  assert(assistantOff.status() === 403 && (await assistantOff.json()).code === "workspace_module_disabled" &&
    providerCalls === callsBefore + 1, "Paused assistant called the provider");

  await checkbox("Inventario").check();
  await save();
  assert(JSON.stringify((await (await products()).json()).products) === JSON.stringify(before), "Inventory data changed during module pause or resume");
  await assertAccessible(ownerPage, "workspace module settings mobile");
  await ownerPage.goto(analytics);
  await ownerPage.getByRole("region", { name: "Inventario", exact: true }).getByText("Varianti esaurite").waitFor();
  assert(await ownerPage.getByRole("region", { name: "Storico mensile Booking" }).count() === 0, "Paused Booking still exposed its history");
}

async function verifyAnalytics({ ownerPage, memberPage, origin, org, otherOrg, ownerId, memberId }) {
  const dashboard = (id) => `${origin}/dashboard?org=${id}`;
  const analytics = (id) => `${origin}/dashboard/analytics?org=${id}`;
  await ownerPage.goto(analytics(org.id));
  await ownerPage.getByText("Nessun dato mensile disponibile.", { exact: true }).waitFor();
  await testDb.query(`INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count)
    SELECT organization_id, (date_trunc('month', CURRENT_TIMESTAMP) - make_interval(months => age))::date, status, count
    FROM (VALUES ($1::uuid, 5, 'confirmed', 11), ($1, 5, 'cancelled', 7),
                 ($1, 1, 'confirmed', 97), ($1, 16, 'cancelled', 98), ($2::uuid, 5, 'confirmed', 99))
      AS fixture(organization_id, age, status, count)`, [org.id, otherOrg.id]);
  await testDb.query(`INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count)
    VALUES ($1, (date_trunc('month', CURRENT_TIMESTAMP) - INTERVAL '6 months')::date, 'confirmed', 4)`, [org.id]);
  await testDb.query(`INSERT INTO app.inventory_variants (organization_id, product_id, name, sku)
    SELECT organization_id, id, 'Statistica riservata prodotto', 'EMPTY-METRIC'
    FROM app.inventory_products WHERE organization_id = $1`, [org.id]);
  await testDb.query(`INSERT INTO app.knowledge_documents
      (organization_id, title, body, status, created_by_user_id, updated_by_user_id, published_at)
    SELECT $1, 'Statistica riservata fonte', 'Statistica riservata contenuto', status, $2, $2,
      CASE WHEN status = 'published' THEN CURRENT_TIMESTAMP END
    FROM (VALUES ('published'), ('draft'), ('draft')) AS sources(status)`, [org.id, ownerId]);

  async function checkDashboard(page, id, expectedInventory, expectedKnowledge, expectedBooking) {
    const response = await page.goto(analytics(id));
    assert(response?.ok() && response.headers()["cache-control"]?.includes("no-store"),
      "Analytics had no private cache control or failed to load");
    const section = (name) => page.getByRole("region", { name, exact: true });
    await section("Inventario").getByText("Varianti esaurite", { exact: true }).waitFor();
    const inventory = (await section("Inventario").locator("dd").allTextContents()).join(",");
    assert(inventory === expectedInventory, `Wrong inventory aggregates: expected ${expectedInventory}, found ${inventory}`);
    assert((await section("Informazioni aziendali").locator("dd").allTextContents()).join(",") === expectedKnowledge,
      "Wrong knowledge aggregates or foreign documents counted");
    const rows = section("Storico mensile Booking").locator("tbody tr");
    const visible = await rows.evaluateAll((entries) => entries.map((entry) =>
      Array.from(entry.querySelectorAll("td")).slice(1).map((cell) => cell.textContent).join(":")));
    assert(visible.join(",") === expectedBooking, "Booking included a foreign, recent, expired or unreleased group");
    assert(!(await page.content()).match(/Statistica riservata|browser@example\.invalid|EMPTY-METRIC/),
      "Analytics serialized a document, SKU or customer contact");
  }

  await ownerPage.goto(dashboard(org.id));
  await ownerPage.getByRole("link", { name: "Apri statistiche" }).click();
  await ownerPage.waitForURL(analytics(org.id));
  await checkDashboard(ownerPage, org.id, "1,2,1", "1,2", "Annullati:7,Confermati:11");
  await assertAccessible(ownerPage, "analytics mobile");
  assert(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Analytics has horizontal overflow");
  await ownerPage.goto(analytics(otherOrg.id));
  await ownerPage.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
  assert(await ownerPage.getByRole("table").count() === 0, "Foreign workspace exposed its history");

  const change = (data) => ownerPage.request.patch(`${origin}/api/v1/organizations/current/memberships/${memberId}`, {
    headers: { origin, "x-organization-id": org.id }, data,
  });
  assert((await change({ action: "change_role", role: "member", expectedVersion: 1 })).ok(), "Analytics member setup failed");
  await memberPage.goto(dashboard(org.id));
  await memberPage.getByRole("heading", { name: org.name }).waitFor();
  assert(await memberPage.getByRole("link", { name: "Apri statistiche" }).count() === 0, "Member saw analytics navigation");
  await memberPage.goto(analytics(org.id));
  await memberPage.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();

  assert((await change({ action: "change_role", role: "admin", expectedVersion: 2 })).ok(), "Analytics admin setup failed");
  await checkDashboard(memberPage, org.id, "1,2,1", "1,2", "Annullati:7,Confermati:11");
  assert((await change({ action: "revoke", expectedVersion: 3 })).ok(), "Analytics access revocation failed");
  await memberPage.goto(analytics(org.id));
  await memberPage.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
  assert(await memberPage.getByRole("table").count() === 0, "Revoked session still received analytics");
  await checkDashboard(memberPage, otherOrg.id, "1,2,2", "0,0", "Confermati:99");

  const anon = await browser.newContext();
  try {
    const guest = await anon.newPage();
    await guest.goto(analytics(org.id));
    await guest.waitForURL(`${origin}/sign-in`);
  } finally {
    await anon.close();
  }
}

async function verifyInventory({ page, memberPage, memberId, origin, organizationId, otherOrganizationId }) {
  page.setDefaultTimeout(12_000);
  const inventory = "/api/v1/inventory";
  const dashboard = `${origin}/dashboard/inventory?org=${organizationId}`;
  const request = (path, { session = page, org = organizationId, method = "GET", data, requestOrigin = origin } = {}) =>
    session.request.fetch(origin + path, {
      method, headers: { "x-organization-id": org, ...(method !== "GET" ? { origin: requestOrigin } : {}) }, data, timeout: 12_000,
    });

  await page.goto(`${origin}/dashboard?org=${organizationId}`);
  await page.getByRole("link", { name: "Apri inventario", exact: true }).click();
  await page.getByRole("heading", { name: "Inventario", exact: true }).waitFor();
  await page.getByText("Nessun prodotto nel catalogo.").waitFor();
  const productName = '=Prodotto, "demo"';
  await page.getByLabel("Nome prodotto").fill(productName);
  const created = page.waitForResponse((item) => item.url().endsWith("/inventory/products") && item.request().method() === "POST");
  await page.getByRole("button", { name: "Aggiungi prodotto" }).click();
  const productResponse = await created;
  assert(productResponse.status() === 201, "Inventory product creation failed");
  await page.getByRole("link", { name: productName }).click();
  await page.getByRole("heading", { name: productName }).waitFor();
  const listing = await request(inventory + "/products");
  const { products: [product] } = await listing.json();
  assert(listing.ok() && product?.name === productName, "Created product was absent from the inventory list");
  const productPath = `${inventory}/products/${product.id}`;
  await page.getByLabel("Nome variante").fill("Standard");
  await page.getByLabel("SKU", { exact: true }).fill("mix-7");
  const variantCreated = page.waitForResponse((item) => item.url().endsWith("/variants") && item.request().method() === "POST");
  await page.getByRole("button", { name: "Aggiungi variante" }).click();
  const variantResponse = await variantCreated;
  assert(variantResponse.status() === 201, "Inventory variant creation failed");
  await page.getByText("0 in giacenza", { exact: true }).waitFor();
  const detail = await request(productPath);
  const { variants: [variant] } = await detail.json();
  assert(detail.ok() && variant?.sku === "MIX-7" && variant.quantity === 0, "Variant was not normalized or initialized to zero");

  const variantPath = `${inventory}/variants/${variant.id}`;
  const movementPath = variantPath + "/movements";
  let browserOperationId;
  await page.route(origin + movementPath, async (route) => {
    browserOperationId = route.request().postDataJSON().operationId;
    const response = await route.fetch();
    assert(response.ok(), "Database rejected first stock adjustment");
    await route.abort("failed");
  }, { times: 1 });
  await page.getByText("Registra carico o scarico", { exact: true }).click();
  await page.getByLabel("Variazione per Standard").fill("5");
  await page.getByRole("button", { name: "Registra movimento" }).click();
  await page.getByText("Connessione interrotta. Riprova la stessa variazione.", { exact: true }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: productName }).waitFor();
  const movementInput = page.getByLabel("Variazione per Standard");
  if (!await movementInput.isVisible()) await page.getByText("Registra carico o scarico", { exact: true }).click();
  const retryButton = page.getByRole("button", { name: "Riprova la stessa variazione" });
  await retryButton.waitFor();
  assert(await movementInput.inputValue() === "5" && !await movementInput.isEditable(), "Stock retry was not restored with its original delta");

  await page.route(origin + movementPath, (route) => route.fulfill({
    status: 429, json: { code: "app_user_rate_limited" },
  }), { times: 1 });
  await retryButton.click();
  await page.getByText("Conferma non ricevuta. Riprova la stessa variazione.", { exact: true }).waitFor();
  const retry = page.waitForRequest((item) => item.url() === origin + movementPath && item.method() === "POST");
  await retryButton.click();
  assert((await retry).postDataJSON().operationId === browserOperationId, "Retry sent a new movement ID");
  await page.getByText("Movimento registrato.", { exact: true }).waitFor();
  await page.getByText("5 in giacenza", { exact: true }).waitFor();
  assert(await movementInput.isEditable() && await movementInput.inputValue() === "", "Successful replay did not clear the pending movement");
  await assertAccessible(page, "inventory stock mobile");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Mobile inventory has horizontal overflow");

  const first = { delta: -4, operationId: randomUUID() };
  const second = { delta: -4, operationId: randomUUID() };
  const move = (data) => request(movementPath, { method: "POST", data });
  const results = await Promise.all([move(first), move(second)]);
  assert(results.map((item) => item.status()).sort().join(",") === "200,409", "Concurrent stock changes were not serialized");
  const accepted = results[0].ok() ? first : second;
  assert((await (await move(accepted)).json()).movement.quantityAfter === 1, "Stock retry did not return the committed result");
  const conflict = await move({ ...accepted, delta: -3 });
  assert(conflict.status() === 409 && (await conflict.json()).code === "inventory_operation_conflict", "Stock ID could be reused with another payload");
  const overCapacity = await move({ delta: 1_000_000_000, operationId: randomUUID() });
  assert(overCapacity.status() === 409 && (await overCapacity.json()).code === "inventory_quantity_out_of_range",
    "Stock accepted an adjustment above the maximum quantity");
  assert((await move({ delta: 0.5, operationId: randomUUID() })).status() === 422, "Stock accepted a fractional adjustment");
  const stored = await testDb.query(
    "SELECT quantity_after FROM app.inventory_movements WHERE organization_id = $1 AND variant_id = $2 ORDER BY quantity_after",
    [organizationId, variant.id],
  );
  assert(stored.rows.map((entry) => entry.quantity_after).join(",") === "1,5", "Retry or rejected movement wrote an additional event");

  const update = (path, data, options = {}) => request(path, { method: "PATCH", data, ...options });
  const addVariant = (name, sku) => request(productPath + "/variants", { method: "POST", data: { name, sku } });
  assert((await addVariant("Duplicata", "mix-7")).status() === 409, "Duplicate SKU accepted");
  assert((await addVariant("Invalida", "×")).status() === 422, "Malformed SKU was accepted");
  assert((await update(variantPath, { name: "Standard", sku: "Mix-7" })).ok(), "Variant edit failed");
  assert((await update(productPath, { name: productName })).ok(), "Product edit failed");
  assert((await update(productPath, { name: "CSRF" }, { requestOrigin: "https://elsewhere.example.invalid" })).status() === 403,
    "Cross-origin inventory change allowed");

  const exportPath = inventory + "/export?org=" + organizationId;
  assert((await request(productPath, { session: memberPage })).status() === 404, "Nonmember read the inventory");
  assert((await request(productPath, { session: memberPage, org: otherOrganizationId })).status() === 404, "Foreign inventory resource was readable");
  assert((await update(variantPath, { name: "Foreign", sku: "WRONG" }, { session: memberPage, org: otherOrganizationId })).status() === 404,
    "Foreign inventory variant was editable");
  assert((await request(movementPath, { session: memberPage, org: otherOrganizationId, method: "POST", data: { ...first, delta: 1 } })).status() === 404,
    "Foreign inventory variant accepted a movement");

  const otherProduct = await request(inventory + "/products", {
    session: memberPage, org: otherOrganizationId, method: "POST", data: { name: "Other inventory only" },
  });
  assert(otherProduct.status() === 201, "Second inventory could not create its own product");
  const otherProductId = (await otherProduct.json()).product.id;
  try {
    await testDb.query("INSERT INTO app.inventory_variants (organization_id, product_id, name, sku) VALUES ($1, $2, 'Foreign', 'FOREIGN-SQL')",
      [organizationId, otherProductId]);
    assert(false, "The composite inventory FK accepted a product from another organization");
  } catch (error) {
    if (error.code !== "23503") throw error;
  }
  for (const sku of ["MIX-7", "ONLY-OTHER"]) {
    const otherVariant = await request(`${inventory}/products/${otherProductId}/variants`, {
      session: memberPage, org: otherOrganizationId, method: "POST", data: { name: "Altra", sku },
    });
    assert(otherVariant.status() === 201, "Variant SKU was not unique only within its organization");
  }

  const membership = await page.request.post(origin + "/api/v1/organizations/current/memberships", {
    headers: { origin, "x-organization-id": organizationId }, data: { userId: memberId, role: "member" },
  });
  assert(membership.status() === 201, "Inventory member setup failed");
  assert((await request(productPath, { session: memberPage })).ok(), "Member inventory read failed");
  assert((await request(exportPath, { session: memberPage })).status() === 403, "Member downloaded CSV");
  assert((await update(productPath, { name: "Member write" }, { session: memberPage })).status() === 403, "Member wrote inventory");
  assert((await request(movementPath, { session: memberPage, method: "POST", data: { ...first, delta: 1 } })).status() === 403,
    "Member adjusted stock");
  await memberPage.goto(dashboard + "&product=" + product.id);
  await memberPage.getByText("1 in giacenza", { exact: true }).waitFor();
  assert(await memberPage.getByRole("button", { name: "Aggiungi variante" }).count() === 0, "Member saw inventory edit controls");
  await testDb.query("UPDATE app.memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2", [organizationId, memberId]);
  assert((await request(exportPath, { session: memberPage })).ok(), "Inventory admin could not export");
  assert((await update(variantPath, { name: "Standard", sku: "Mix-7" }, { session: memberPage })).ok(), "Inventory admin could not edit");
  const actorConflict = await request(movementPath, { session: memberPage, method: "POST", data: accepted });
  assert(actorConflict.status() === 409 && (await actorConflict.json()).code === "inventory_operation_conflict",
    "A second authorized user could retrieve another user's movement receipt");

  await page.goto(dashboard);
  const download = page.waitForEvent("download", { timeout: 12_000 });
  await page.getByRole("link", { name: "Scarica CSV" }).click();
  assert((await download).suggestedFilename() === "inventario.csv", "Browser did not download the inventory CSV");
  const exportResponse = await request(exportPath);
  const csv = await exportResponse.text();
  assert(exportResponse.ok() && exportResponse.headers()["cache-control"] === "no-store" &&
    csv.includes(`"'=Prodotto, ""demo""","Standard","MIX-7",1`) && !csv.includes("Other inventory only"), "CSV escaped data incorrectly or crossed tenants");

  const callsBefore = providerCalls;
  const ask = (question) => request("/api/v1/ai/chat", { method: "POST", data: { question } });
  const available = await ask("Giacenza MIX-7?");
  assert(available.ok() && (await available.json()).answer.includes("1 unità in giacenza"), "Inventory tool did not read the current stock");
  const isolated = await ask("Giacenza ONLY-OTHER?");
  assert(isolated.ok() && (await isolated.json()).answer.startsWith("Non trovo"), "Inventory tool read a foreign SKU");
  const unmentioned = await ask("Giacenza senza codice");
  assert(unmentioned.ok() && (await unmentioned.json()).answer.includes("indica lo SKU esatto"), "Inventory tool accepted a SKU invented by the provider");
  const wrongScope = await ask("Giacenza MIX-7 con selettore");
  assert(wrongScope.status() === 502 && (await wrongScope.json()).code === "ai_invalid_tool_call", "Inventory tool accepted extra scope parameters");
  assert(providerCalls - callsBefore === 4, "Inventory tool sent database results back to the provider");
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
    latestTools = input.tools?.map((tool) => tool.name) ?? [];
    assert(request.url === "/v1/responses" && input.tool_choice === "required" && chatDay,
      "Unexpected provider request in dashboard test");
    const question = input.input.find((item) => item.role === "user")?.content;
    const clarify = question === "Vorrei prenotare";
    const help = question === "Tema senza risposta";
    const inventory = question?.startsWith("Giacenza ");
    const name = inventory ? "lookup_inventory_stock" : clarify ? "clarify_booking_request" : help ? "lookup_business_info" : "find_available_slots";
    const args = inventory ? { sku: question.includes("ONLY-OTHER") ? "ONLY-OTHER" : "MIX-7" } :
      clarify || help ? {} : { serviceName: "Taglio prova", day: chatDay };
    if (inventory && question.includes("selettore")) args.organizationId = randomUUID();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ output: [{ type: "function_call", name, call_id: "dashboard_call",
      arguments: JSON.stringify(args) }], usage: { input_tokens: 10, output_tokens: 5 } }));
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
    if (!response.ok) throw new Error(`${label} sign-up failed: HTTP ${response.status}`);
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    return { id: (await response.json()).user.id, email, password, cookie };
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
  const freshUserId = (await signUpResult.json()).user.id;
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

  await verifyInventory({ page, memberPage: freshPage, memberId: freshUserId, origin,
    organizationId: secondOrg.id, otherOrganizationId: otherOrg.id });

  const teamRecipient = await signUp("Eva Invito");
  await testDb.query('UPDATE public."user" SET "emailVerified" = true WHERE id = $1', [teamRecipient.id]);
  await verifyTeam(page, teamRecipient, firstOrg, origin);
  await verifyWorkspaceSettings(page, firstOrg, origin);
  await verifyAnalytics({ ownerPage: page, memberPage: freshPage, origin,
    org: secondOrg, otherOrg, ownerId: alice.id, memberId: freshUserId });
  await verifyWorkspaceModules(page, secondOrg.id, origin);

  await page.goto(`${origin}/dashboard?org=${otherOrg.id}`);
  await page.getByRole("heading", { name: "Non troviamo questo workspace." }).waitFor();
  assert(await page.getByRole("heading", { name: "Non troviamo questo workspace." }).isVisible(), "Cross-tenant dashboard was not denied");
  await page.goto(`${origin}/dashboard?org=${secondOrg.id}`);
  await page.getByRole("button", { name: "Esci" }).click();
  await page.waitForURL(`${origin}/sign-in`);
  await page.goto(`${origin}/dashboard`);
  await page.waitForURL(`${origin}/sign-in`);

  console.log("Dashboard e2e: login, tenant switch/deny, booking, inventory, team, settings, modules, analytics, mobile and axe passed");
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
