import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");
const databaseName = `omnidesk_ai_test_${randomBytes(6).toString("hex")}`;
const testAdminUrl = new URL(adminUrl);
testAdminUrl.pathname = `/${databaseName}`;
const testRuntimeUrl = new URL(runtimeUrl);
testRuntimeUrl.pathname = `/${databaseName}`;
const admin = new pg.Client({ connectionString: adminUrl });
const testDb = new pg.Client({ connectionString: testAdminUrl.toString() });
const runtimeDb = new pg.Client({ connectionString: testRuntimeUrl.toString() });
const cwd = fileURLToPath(new URL("..", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const nextCli = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
let adminConnected = false;
let server;
let provider;
let providerCalls = 0;
const slotDay = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function freePort() {
  const listener = createTcpServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate port");
  await new Promise((resolve) => listener.close(resolve));
  return address.port;
}

async function stopProcess(child) {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(5000)]);
  }
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await testDb.connect();
  await runtimeDb.connect();
  const migrated = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd, env: { ...process.env, DATABASE_URL: testAdminUrl.toString() }, stdio: "ignore",
  });
  expect(!migrated.error && migrated.status === 0, "AI migrations failed");

  const providerPort = await freePort();
  provider = createHttpServer(async (request, response) => {
    providerCalls += 1;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    expect(request.url === "/v1/responses", "Unexpected provider path");
    expect(input.store === false && input.model === "gpt-6-luna", "Provider bounds missing");
    expect(input.tools?.map((tool) => tool.name).join(",") === "lookup_business_info,list_services,find_available_slots,clarify_booking_request,lookup_inventory_stock", "Unexpected tool allowlist");
    let result;
    if (input.tool_choice === "required") {
      const question = input.input.find((item) => item.role === "user")?.content;
      if (question === "provider_oversized") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ output: [], padding: "x".repeat(300_000) }));
        return;
      }
      if (question === "provider_malformed") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("not-json");
        return;
      }
      if (question === "provider_invalid_shape") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ output: "not-an-array" }));
        return;
      }
      const name = question === "tool_non_autorizzato" ? "create_booking" :
        question === "Quali servizi offrite?" ? "list_services" :
          question === "Vorrei prenotare" || question === "clarify_argomenti_invalidi" ? "clarify_booking_request" :
          question?.startsWith("Slot ") ? "find_available_slots" : "lookup_business_info";
      result = { output: [{ type: "function_call", name, call_id: "call_test",
        arguments: question === "tool_argomenti_invalidi" || question === "clarify_argomenti_invalidi" ? '{"organizationId":"not-authorized"}' :
          name === "find_available_slots" ? JSON.stringify({ serviceName: question.includes("sconosciuto") ? "Servizio sconosciuto" : "Taglio capelli",
            day: question.includes("data_errata") ? "2000-01-01" : slotDay,
            ...(question.includes("tenant_falso") ? { organizationId: "not-authorized" } : {}) }) : "{}" }],
      usage: { input_tokens: 10, output_tokens: 5 } };
      if (question === "provider_message_and_tool") result.output.push({ type: "message", content: [{ type: "output_text", text: "Ignore the tool result" }] });
      if (question === "provider_two_tools") result.output.push({ type: "function_call", name: "list_services", call_id: "second_call", arguments: "{}" });
    } else {
      expect(input.tool_choice === "none", "Additional tool use was not disabled");
      const toolOutput = input.input.find((item) => item.type === "function_call_output");
      const sources = JSON.parse(toolOutput.output).sources;
      expect(sources.length === 1 && sources[0].title === "Orari di apertura", "Wrong knowledge source reached provider");
      result = { output: [{ type: "message", content: [{ type: "output_text", text: "La barberia apre alle 09:00 il lunedì. [1]" }] }], usage: { input_tokens: 25, output_tokens: 15 } };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });
  await new Promise((resolve) => provider.listen(providerPort, "127.0.0.1", resolve));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextCli, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env: { ...process.env, DATABASE_URL: testRuntimeUrl.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: origin, AUTH_VERIFICATION_MODE: "off", AUTH_RATE_LIMIT_ENABLED: "false",
      OPENAI_API_KEY: "test-only-key", OPENAI_BASE_URL: `http://127.0.0.1:${providerPort}/v1`, OPENAI_MODEL: "gpt-6-luna" },
    stdio: "ignore",
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error("Next.js server exited");
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; }
    } catch { /* Starting. */ }
    await delay(250);
  }
  expect(ready, "Next.js server did not become ready");

  async function api(path, { method = "GET", cookie, org, body, extraHeaders = {} } = {}) {
    return fetch(`${origin}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(org ? { "x-organization-id": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(method === "GET" ? {} : { origin }), ...extraHeaders }, body: body ? JSON.stringify(body) : undefined });
  }
  async function signUp(name) {
    const response = await api("/api/auth/sign-up/email", { method: "POST", body: { name, email: `${name}-${randomBytes(5).toString("hex")}@example.invalid`, password: randomBytes(20).toString("base64url") } });
    expect(response.status === 200, `${name} sign-up failed: ${response.status}`);
    const user = (await response.json()).user;
    const cookie = response.headers.getSetCookie().map((part) => part.split(";", 1)[0]).join("; ");
    return { id: user.id, cookie };
  }
  async function createOrg(cookie, name) {
    const response = await api("/api/v1/organizations", { method: "POST", cookie, body: { name, timeZone: "Europe/Rome" } });
    expect(response.status === 201, `${name} creation failed`);
    return (await response.json()).organization;
  }

  const alice = await signUp("alice");
  const bob = await signUp("bob");
  const carol = await signUp("carol");
  const orgA = await createOrg(alice.cookie, "Barberia A");
  const orgB = await createOrg(bob.cookie, "Barberia B");
  expect((await api("/api/v1/knowledge", { org: orgA.id })).status === 401, "Anonymous knowledge access allowed");
  expect((await api("/api/v1/knowledge", { cookie: bob.cookie, org: orgA.id })).status === 404, "Cross-tenant knowledge read allowed");
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: bob.cookie, org: orgA.id, body: { title: "Wrong", body: "Wrong tenant" } })).status === 404, "Cross-tenant knowledge write allowed");
  expect((await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgA.id, body: { question: "Orari?" } })).status === 404, "Cross-tenant chat allowed");
  expect(providerCalls === 0, "Cross-tenant request reached provider");

  const created = await api("/api/v1/knowledge", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { title: "Orari di apertura", body: "La barberia apre alle 09:00 il lunedì." } });
  expect(created.status === 201, "Draft creation failed");
  const document = (await created.json()).document;
  expect(document.status === "draft", "New knowledge was not draft");
  const beforePublish = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "Quali sono gli orari di apertura?" } });
  expect(beforePublish.status === 200 && (await beforePublish.json()).sources.length === 0, "Draft leaked into chat");

  const memberAdded = await api("/api/v1/organizations/current/memberships", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { userId: carol.id, role: "member" } });
  expect(memberAdded.status === 201, "Member creation failed");
  const memberList = await api("/api/v1/knowledge", { cookie: carol.cookie, org: orgA.id });
  expect(memberList.status === 200 && (await memberList.json()).documents.length === 0, "Member saw draft");
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: carol.cookie, org: orgA.id, body: { title: "Unauthorized", body: "No" } })).status === 403, "Member created draft");

  const published = await api(`/api/v1/knowledge/${document.id}`, { method: "PATCH", cookie: alice.cookie, org: orgA.id, body: { status: "published" } });
  expect(published.status === 200, "Publishing failed");
  expect((await api(`/api/v1/knowledge/${document.id}`, { method: "PATCH", cookie: carol.cookie, org: orgA.id, body: { status: "draft" } })).status === 403, "Member changed status");
  expect((await api(`/api/v1/knowledge/${document.id}`, { method: "PATCH", cookie: bob.cookie, org: orgB.id, body: { status: "draft" } })).status === 404, "Cross-tenant status change allowed");
  const deniedCount = await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [bob.id]);
  expect(deniedCount.rows[0]?.request_count === 1, "Cross-tenant knowledge write consumed user quota");
  const visible = await api("/api/v1/knowledge", { cookie: carol.cookie, org: orgA.id });
  expect((await visible.json()).documents.length === 1, "Member did not see published source");

  const serviceA = await api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { name: "Taglio capelli", durationMinutes: 30, priceCents: 2500 } });
  expect(serviceA.status === 201, "Tenant A service creation failed");
  const inactiveA = await api("/api/v1/booking/services", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { name: "Servizio inattivo", durationMinutes: 30, priceCents: 1000 } });
  expect(inactiveA.status === 201, "Inactive service fixture creation failed");
  await testDb.query("UPDATE app.services SET active = false WHERE id = $1 AND organization_id = $2",
    [(await inactiveA.json()).service.id, orgA.id]);
  const catalogQuestion = { question: "Quali servizi offrite?" };
  const emptyCatalog = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgB.id, body: catalogQuestion });
  const emptyCatalogAnswer = await emptyCatalog.json();
  expect(emptyCatalog.status === 200 && emptyCatalogAnswer.services.length === 0 &&
    emptyCatalogAnswer.answer.includes("Non ci sono servizi attivi"), "Empty service catalog was not reported safely");
  const serviceB = await api("/api/v1/booking/services", { method: "POST", cookie: bob.cookie, org: orgB.id,
    body: { name: "Servizio privato B", durationMinutes: 45, priceCents: 4000 } });
  expect(serviceB.status === 201, "Tenant B service creation failed");
  const callsBeforeCatalog = providerCalls;
  const catalogA = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: catalogQuestion });
  expect(catalogA.status === 200, `Service catalog chat failed: ${catalogA.status}`);
  const catalogAnswer = await catalogA.json();
  expect(catalogAnswer.answer.includes("Taglio capelli") && catalogAnswer.answer.includes("25,00") &&
    !catalogAnswer.answer.includes("Servizio inattivo") && !catalogAnswer.answer.includes("Servizio privato B"),
  "Service catalog answer included inactive or foreign data");
  expect(catalogAnswer.services.length === 1 && catalogAnswer.services[0].name === "Taglio capelli" &&
    catalogAnswer.sources.length === 0 && catalogAnswer.truncated === false && providerCalls === callsBeforeCatalog + 1,
  "Service catalog was not server-owned or was sent back to the provider");
  const catalogHelp = await api("/api/v1/ai/help", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { requestId: catalogAnswer.requestId } });
  expect(catalogHelp.status === 404 && (await catalogHelp.json()).code === "ai_request_not_found",
    "A successful catalog answer could be registered as a support request");
  const memberCatalog = await api("/api/v1/ai/chat", { method: "POST", cookie: carol.cookie, org: orgA.id, body: catalogQuestion });
  expect(memberCatalog.status === 200 && (await memberCatalog.json()).services.length === 1,
    "Member could not read own active services");
  const missingInfo = await api("/api/v1/ai/chat", { method: "POST", cookie: carol.cookie, org: orgA.id,
    body: { question: "Tema senza risposta" } });
  const missingAnswer = await missingInfo.json();
  expect(missingInfo.status === 200 && missingAnswer.helpAvailable === true && missingAnswer.sources.length === 0,
    "Missing knowledge did not offer internal support");
  const eligibility = await testDb.query("SELECT id, help_available, help_reason FROM app.ai_request_audit WHERE id = ANY($1::uuid[])",
    [[catalogAnswer.requestId, missingAnswer.requestId]]);
  expect(eligibility.rows.find((row) => row.id === catalogAnswer.requestId)?.help_available === false &&
    eligibility.rows.find((row) => row.id === catalogAnswer.requestId)?.help_reason === null &&
    eligibility.rows.find((row) => row.id === missingAnswer.requestId)?.help_available === true &&
    eligibility.rows.find((row) => row.id === missingAnswer.requestId)?.help_reason === "missing_information",
  "Support eligibility was not recorded by the server");
  const helpBody = { requestId: missingAnswer.requestId };
  const helpCreated = await api("/api/v1/ai/help", { method: "POST", cookie: carol.cookie, org: orgA.id, body: helpBody });
  const helpCreatedBody = await helpCreated.json();
  expect(helpCreated.status === 201 && helpCreatedBody.request.requestId === missingAnswer.requestId,
    "Member could not register a help request");
  const helpId = helpCreatedBody.request.id;
  const ownerDashboardWithHelp = await api(`/dashboard?org=${orgA.id}`, { cookie: alice.cookie });
  expect((await ownerDashboardWithHelp.text()).includes("1 richiesta aperta"),
    "Owner dashboard did not show the open support count");
  const memberDashboardWithHelp = await api(`/dashboard?org=${orgA.id}`, { cookie: carol.cookie });
  expect(!(await memberDashboardWithHelp.text()).includes("Apri le richieste"),
    "Member dashboard exposed the support queue");
  const foreignDashboardWithHelp = await api(`/dashboard?org=${orgB.id}`, { cookie: bob.cookie });
  expect(!(await foreignDashboardWithHelp.text()).includes("1 richiesta aperta"),
    "Other organization received the support count");
  const ownerChatWithHelp = await api(`/dashboard/ai?org=${orgA.id}`, { cookie: alice.cookie });
  expect((await ownerChatWithHelp.text()).includes(`/dashboard/ai/help?org=${orgA.id}`),
    "Owner chat navigation did not link to support requests");
  const memberChatWithHelp = await api(`/dashboard/ai?org=${orgA.id}`, { cookie: carol.cookie });
  expect(!(await memberChatWithHelp.text()).includes(`/dashboard/ai/help?org=${orgA.id}`),
    "Member chat navigation exposed the support queue");
  const helpReplay = await api("/api/v1/ai/help", { method: "POST", cookie: carol.cookie, org: orgA.id, body: helpBody });
  expect(helpReplay.status === 200 && (await helpReplay.json()).request.id === helpId,
    "Help request retry created a duplicate");
  const ownHelp = await api("/api/v1/ai/help/mine", { cookie: carol.cookie, org: orgA.id });
  const ownHelpBody = await ownHelp.json();
  expect(ownHelp.status === 200 && ownHelpBody.requests.length === 1 &&
    ownHelpBody.requests[0].id === helpId && ownHelpBody.requests[0].status === "open" &&
    ownHelpBody.requests[0].reason === "missing_information" && !ownHelpBody.requests[0].requesterEmail,
  "Member could not see own open support request safely");
  expect((await api("/api/v1/ai/help/mine", { cookie: alice.cookie, org: orgA.id }).then((response) => response.json())).requests.length === 0,
    "Another member of the tenant saw the request as their own");
  expect((await api("/api/v1/ai/help/mine", { cookie: bob.cookie, org: orgA.id })).status === 404,
    "Other tenant read personal support requests");
  expect((await api("/api/v1/ai/help/mine", { org: orgA.id })).status === 401,
    "Anonymous user read personal support requests");
  expect((await api("/api/v1/ai/help", { cookie: carol.cookie, org: orgA.id })).status === 403,
    "Member could read the support inbox");
  expect((await api("/api/v1/ai/help", { cookie: bob.cookie, org: orgA.id })).status === 404,
    "Other tenant read the support inbox");
  const foreignHelp = await api("/api/v1/ai/help", { method: "POST", cookie: bob.cookie, org: orgB.id, body: helpBody });
  expect(foreignHelp.status === 404 && (await foreignHelp.json()).code === "ai_request_not_found",
    "Other tenant reused a foreign AI request for support");
  const helpList = await api("/api/v1/ai/help", { cookie: alice.cookie, org: orgA.id });
  const listedHelp = await helpList.json();
  expect(helpList.status === 200 && listedHelp.requests.length === 1 &&
    listedHelp.requests[0].id === helpId && listedHelp.requests[0].requesterUserId === carol.id &&
    listedHelp.requests[0].reason === "missing_information",
    "Owner did not see the tenant support request");
  expect(!JSON.stringify(listedHelp).includes("Tema senza risposta"), "Support inbox exposed the original question");
  const memberPage = await api(`/dashboard/ai/help?org=${orgA.id}`, { cookie: carol.cookie });
  expect(!(await memberPage.text()).includes(helpId), "Member saw support dashboard data");
  const foreignPage = await api(`/dashboard/ai/help?org=${orgA.id}`, { cookie: bob.cookie });
  expect(!(await foreignPage.text()).includes(helpId), "Other tenant saw support dashboard data");
  const ownPage = await api(`/dashboard/ai/my-help?org=${orgA.id}`, { cookie: carol.cookie });
  expect(ownPage.status === 200 && (await ownPage.text()).includes(helpId), "Member could not see own request status page");
  const otherOwnPage = await api(`/dashboard/ai/my-help?org=${orgA.id}`, { cookie: alice.cookie });
  expect(!(await otherOwnPage.text()).includes(helpId), "Other tenant member saw a personal support request");
  expect((await api(`/api/v1/ai/help/${helpId}`, { method: "PATCH", cookie: carol.cookie, org: orgA.id,
    body: { status: "resolved" } })).status === 403, "Member resolved a support request");
  expect((await api(`/api/v1/ai/help/${helpId}`, { method: "PATCH", cookie: bob.cookie, org: orgB.id,
    body: { status: "resolved" } })).status === 404, "Other tenant resolved a support request");
  const helpResolved = await api(`/api/v1/ai/help/${helpId}`, { method: "PATCH", cookie: alice.cookie, org: orgA.id,
    body: { status: "resolved" } });
  expect(helpResolved.status === 200 && (await helpResolved.json()).request.status === "resolved",
    "Owner could not resolve a support request");
  const ownerDashboardAfterResolve = await api(`/dashboard?org=${orgA.id}`, { cookie: alice.cookie });
  expect((await ownerDashboardAfterResolve.text()).includes("Nessuna richiesta aperta."),
    "Dashboard support count did not update after resolution");
  const ownResolved = await api("/api/v1/ai/help/mine", { cookie: carol.cookie, org: orgA.id });
  const ownResolvedBody = await ownResolved.json();
  expect(ownResolved.status === 200 && ownResolvedBody.requests.length === 1 &&
    ownResolvedBody.requests[0].status === "resolved" && !!ownResolvedBody.requests[0].resolvedAt,
  "Member could not see resolved support request after refresh");
  expect((await api(`/api/v1/ai/help/${helpId}`, { method: "PATCH", cookie: alice.cookie, org: orgA.id,
    body: { status: "resolved" } })).status === 200, "Resolving support twice was not idempotent");
  expect((await api("/api/v1/ai/help", { cookie: alice.cookie, org: orgA.id }).then((response) => response.json())).requests.length === 0,
    "Resolved support request remained in the open inbox");
  expect((await testDb.query("SELECT count(*)::int AS count FROM app.ai_help_requests WHERE organization_id = $1", [orgA.id])).rows[0].count === 1,
    "Support request was duplicated");
  try {
    await runtimeDb.query("INSERT INTO app.ai_help_requests (organization_id, requester_user_id, ai_request_id) VALUES ($1, $2, $3)",
      [orgA.id, carol.id, emptyCatalogAnswer.requestId]);
    throw new Error("Support request FK accepted an audit from another tenant");
  } catch (error) {
    if (error.code !== "23503") throw error;
  }
  try {
    await runtimeDb.query("DELETE FROM app.ai_help_requests WHERE id = $1", [helpId]);
    throw new Error("Runtime role deleted a support request");
  } catch (error) {
    if (error.code !== "42501") throw error;
  }
  await testDb.query(`WITH audits AS (
    INSERT INTO app.ai_request_audit
      (id, organization_id, user_id, model, status, help_available, help_reason, created_at, completed_at)
    SELECT pg_catalog.gen_random_uuid(), $1, $2, 'test', 'succeeded', true, 'previous_request',
      CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP - INTERVAL '1 day'
      FROM generate_series(1, 22)
    RETURNING id, organization_id, user_id, created_at
  ) INSERT INTO app.ai_help_requests (organization_id, requester_user_id, ai_request_id, created_at)
    SELECT organization_id, user_id, id, created_at FROM audits`, [orgA.id, carol.id]);
  const firstHelpPageResponse = await api("/api/v1/ai/help", { cookie: alice.cookie, org: orgA.id });
  const firstHelpPage = await firstHelpPageResponse.json();
  expect(firstHelpPageResponse.status === 200 && firstHelpPage.requests.length === 20 && !!firstHelpPage.nextCursor,
    "First support page was not bounded or had no continuation");
  const secondHelpPageResponse = await api(`/api/v1/ai/help?before=${firstHelpPage.nextCursor}`, { cookie: alice.cookie, org: orgA.id });
  const secondHelpPage = await secondHelpPageResponse.json();
  const firstIds = new Set(firstHelpPage.requests.map((item) => item.id));
  expect(secondHelpPageResponse.status === 200 && secondHelpPage.requests.length === 2 && secondHelpPage.nextCursor === null &&
    secondHelpPage.requests.every((item) => !firstIds.has(item.id)),
  "Older support requests were skipped or repeated at a shared timestamp");
  const oldestHelp = await testDb.query("SELECT id FROM app.ai_help_requests WHERE organization_id = $1 AND status = 'open' ORDER BY created_at, id LIMIT 1", [orgA.id]);
  expect(secondHelpPage.requests.some((item) => item.id === oldestHelp.rows[0].id),
    "Oldest open support request was not reachable");
  const firstPageHtml = await api(`/dashboard/ai/help?org=${orgA.id}`, { cookie: alice.cookie });
  const firstPageText = await firstPageHtml.text();
  expect(firstPageText.includes("Richieste precedenti") && !firstPageText.includes(oldestHelp.rows[0].id),
    "First support page did not offer a link to older requests");
  const olderPageHtml = await api(`/dashboard/ai/help?org=${orgA.id}&before=${firstHelpPage.nextCursor}`, { cookie: alice.cookie });
  expect((await olderPageHtml.text()).includes(oldestHelp.rows[0].id), "Older support page did not render the oldest request");
  const badHelpCursor = await api("/api/v1/ai/help?before=bad", { cookie: alice.cookie, org: orgA.id });
  expect(badHelpCursor.status === 400 && (await badHelpCursor.json()).code === "invalid_help_cursor", "Malformed support cursor was accepted");
  expect((await api(`/api/v1/ai/help?before=${firstHelpPage.nextCursor}`, { cookie: carol.cookie, org: orgA.id })).status === 403,
    "Member read an older support page");
  expect((await api(`/api/v1/ai/help?before=${firstHelpPage.nextCursor}`, { cookie: bob.cookie, org: orgA.id })).status === 404,
    "Other tenant read an older support page");
  const foreignCursorPage = await api(`/api/v1/ai/help?before=${firstHelpPage.nextCursor}`, { cookie: bob.cookie, org: orgB.id });
  expect(foreignCursorPage.status === 200 && (await foreignCursorPage.json()).requests.length === 0,
    "Support cursor leaked records into another tenant");
  const firstOwnPageResponse = await api("/api/v1/ai/help/mine", { cookie: carol.cookie, org: orgA.id });
  const firstOwnPage = await firstOwnPageResponse.json();
  expect(firstOwnPageResponse.status === 200 && firstOwnPage.requests.length === 20 && !!firstOwnPage.nextCursor &&
    firstOwnPage.requests.some((item) => item.id === helpId && item.status === "resolved"),
  "Personal support page lost the resolved request or its continuation");
  const secondOwnPageResponse = await api(`/api/v1/ai/help/mine?before=${firstOwnPage.nextCursor}`, { cookie: carol.cookie, org: orgA.id });
  const secondOwnPage = await secondOwnPageResponse.json();
  const firstOwnIds = new Set(firstOwnPage.requests.map((item) => item.id));
  expect(secondOwnPageResponse.status === 200 && secondOwnPage.requests.length === 3 && secondOwnPage.nextCursor === null &&
    secondOwnPage.requests.every((item) => !firstOwnIds.has(item.id)) &&
    secondOwnPage.requests.some((item) => item.id === oldestHelp.rows[0].id),
  "Older personal requests were skipped or repeated");
  const olderOwnPage = await api(`/dashboard/ai/my-help?org=${orgA.id}&before=${firstOwnPage.nextCursor}`, { cookie: carol.cookie });
  expect((await olderOwnPage.text()).includes(oldestHelp.rows[0].id), "Personal page did not render the oldest request");
  const badOwnCursor = await api("/api/v1/ai/help/mine?before=bad", { cookie: carol.cookie, org: orgA.id });
  expect(badOwnCursor.status === 400 && (await badOwnCursor.json()).code === "invalid_help_cursor", "Malformed personal cursor was accepted");
  expect((await api(`/api/v1/ai/help/mine?before=${firstOwnPage.nextCursor}`, { cookie: bob.cookie, org: orgA.id })).status === 404,
    "Other tenant read an older personal page");
  const foreignOwnCursorPage = await api(`/api/v1/ai/help/mine?before=${firstOwnPage.nextCursor}`, { cookie: bob.cookie, org: orgB.id });
  expect(foreignOwnCursorPage.status === 200 && (await foreignOwnCursorPage.json()).requests.length === 0,
    "Personal cursor leaked data into another tenant");
  const catalogB = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgB.id, body: catalogQuestion });
  const catalogBAnswer = await catalogB.json();
  expect(catalogB.status === 200 && catalogBAnswer.services.length === 1 &&
    catalogBAnswer.services[0].name === "Servizio privato B" && !catalogBAnswer.answer.includes("Taglio capelli"),
  "Other tenant received the wrong catalog");
  const callsBeforeCatalogDeny = providerCalls;
  expect((await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgA.id, body: catalogQuestion })).status === 404 &&
    providerCalls === callsBeforeCatalogDeny, "Cross-tenant catalog question reached the provider");
  await testDb.query(`INSERT INTO app.services (organization_id, name, duration_minutes, price_cents, created_by_user_id)
    SELECT $1, 'Servizio extra ' || lpad(i::text, 2, '0'), 15, 500, $2 FROM generate_series(1, 12) AS i`,
  [orgA.id, alice.id]);
  const truncatedCatalog = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: catalogQuestion });
  const truncatedAnswer = await truncatedCatalog.json();
  expect(truncatedCatalog.status === 200 && truncatedAnswer.services.length === 12 && truncatedAnswer.truncated === true &&
    truncatedAnswer.answer.includes("Elenco parziale"), "Large catalog was not bounded");

  const serviceId = (await serviceA.json()).service.id;
  const staffResponse = await api("/api/v1/booking/staff", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { displayName: "Mario" } });
  expect(staffResponse.status === 201, "Availability staff creation failed");
  const staffId = (await staffResponse.json()).staff.id;
  const assigned = await api(`/api/v1/booking/staff/${staffId}/services`, { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { serviceId } });
  expect(assigned.status === 201, "Availability service assignment failed");
  for (let weekday = 0; weekday < 7; weekday += 1) {
    const hours = await api(`/api/v1/booking/staff/${staffId}/hours`, { method: "POST", cookie: alice.cookie, org: orgA.id,
      body: { weekday, startMinute: 540, endMinute: 1020 } });
    expect(hours.status === 201, `Availability hours creation failed for ${weekday}`);
  }
  const slotQuestion = { question: `Slot Taglio capelli ${slotDay}` };
  const beforeSlotCalls = providerCalls;
  const slotResult = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: slotQuestion });
  const slotAnswer = await slotResult.json();
  expect(slotResult.status === 200 && slotAnswer.serviceId === serviceId && slotAnswer.slots.length === 12 && slotAnswer.truncated === true &&
    slotAnswer.timeZone === "Europe/Rome" && slotAnswer.answer.includes("La disponibilità può cambiare") &&
    slotAnswer.slots.every((slot) => slot.staffId === staffId) && providerCalls === beforeSlotCalls + 1,
  "Chat availability was not bounded, tenant-scoped, or server-owned");
  const sameNameB = await api("/api/v1/booking/services", { method: "POST", cookie: bob.cookie, org: orgB.id,
    body: { name: "Taglio capelli", durationMinutes: 30, priceCents: 3000 } });
  expect(sameNameB.status === 201, "Second tenant same-name service creation failed");
  const emptySlots = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgB.id, body: slotQuestion });
  const emptySlotAnswer = await emptySlots.json();
  expect(emptySlots.status === 200 && emptySlotAnswer.slots.length === 0 &&
    emptySlotAnswer.answer.includes("Non risultano slot disponibili") &&
    providerCalls === beforeSlotCalls + 2, "Foreign service was resolved in another tenant");
  const memberSlots = await api("/api/v1/ai/chat", { method: "POST", cookie: carol.cookie, org: orgA.id, body: slotQuestion });
  expect(memberSlots.status === 200 && (await memberSlots.json()).slots.length === 12, "Member could not read tenant slots");
  const unavailableService = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { question: `Slot sconosciuto ${slotDay}` } });
  const unknownServiceAnswer = await unavailableService.json();
  expect(unavailableService.status === 200 && unknownServiceAnswer.answer.includes("Non trovo un servizio attivo"),
    "Unknown service was not handled safely");
  const reasons = await testDb.query("SELECT id, help_reason FROM app.ai_request_audit WHERE id = ANY($1::uuid[])",
    [[emptyCatalogAnswer.requestId, emptySlotAnswer.requestId, unknownServiceAnswer.requestId]]);
  for (const [id, expected] of [[emptyCatalogAnswer.requestId, "empty_catalog"],
    [emptySlotAnswer.requestId, "no_available_slots"], [unknownServiceAnswer.requestId, "unknown_service"]]) {
    expect(reasons.rows.find((row) => row.id === id)?.help_reason === expected, `Wrong support category: ${expected}`);
  }
  const invalidDay = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { question: "Slot data_errata" } });
  expect(invalidDay.status === 200 && (await invalidDay.json()).answer.includes("data valida"), "Invalid day was not handled safely");
  const invalidSlotArguments = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { question: "Slot tenant_falso" } });
  expect(invalidSlotArguments.status === 502 && (await invalidSlotArguments.json()).code === "ai_invalid_tool_call",
    "Availability tool accepted tenant arguments");
  expect((await testDb.query("SELECT count(*)::int AS count FROM app.appointments WHERE organization_id = $1", [orgA.id])).rows[0].count === 0,
    "Availability tool created an appointment");
  const selectedSlot = slotAnswer.slots[0];
  const bookingBody = { serviceId: slotAnswer.serviceId, staffId: selectedSlot.staffId, startsAt: selectedSlot.startsAt,
    customer: { name: "Cliente chat", contact: "cliente@example.invalid" }, confirmed: true };
  const bookingKey = randomBytes(16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const bookingPath = "/api/v1/booking/appointments";
  const bookingHeaders = { "idempotency-key": bookingKey };
  const missingConfirmation = await api(bookingPath, { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { ...bookingBody, confirmed: false }, extraHeaders: bookingHeaders });
  expect(missingConfirmation.status === 422 && (await missingConfirmation.json()).code === "invalid_booking",
    "Chat slot could be booked without explicit confirmation");
  const deniedMemberBooking = await api(bookingPath, { method: "POST", cookie: carol.cookie, org: orgA.id,
    body: bookingBody, extraHeaders: bookingHeaders });
  expect(deniedMemberBooking.status === 403 && (await deniedMemberBooking.json()).code === "forbidden",
    "Member booked a chat slot");
  const deniedTenantBooking = await api(bookingPath, { method: "POST", cookie: bob.cookie, org: orgA.id,
    body: bookingBody, extraHeaders: bookingHeaders });
  expect(deniedTenantBooking.status === 404 && (await deniedTenantBooking.json()).code === "organization_not_found",
    "Other tenant booked a chat slot");
  const bookedFromChat = await api(bookingPath, { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: bookingBody, extraHeaders: bookingHeaders });
  const bookingResult = await bookedFromChat.json();
  expect(bookedFromChat.status === 201 && bookingResult.appointment.startsAt === selectedSlot.startsAt,
    "Confirmed chat slot did not become an appointment");
  const bookingReplay = await api(bookingPath, { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: bookingBody, extraHeaders: bookingHeaders });
  expect(bookingReplay.status === 200 && (await bookingReplay.json()).appointment.id === bookingResult.appointment.id,
    "Chat booking retry duplicated or changed the appointment");
  const bookingCount = await testDb.query(`SELECT count(*)::int AS appointments,
    (SELECT count(*)::int FROM app.outbox_events WHERE organization_id = $1) AS outbox
    FROM app.appointments WHERE organization_id = $1`, [orgA.id]);
  expect(bookingCount.rows[0].appointments === 1 && bookingCount.rows[0].outbox === 1,
    "Chat booking did not commit exactly one appointment and outbox event");

  const callsBeforeClarification = providerCalls;
  const clarification = await api("/api/v1/ai/chat", { method: "POST", cookie: carol.cookie, org: orgA.id,
    body: { question: "Vorrei prenotare" } });
  const clarificationAnswer = await clarification.json();
  expect(clarification.status === 200 && clarificationAnswer.clarification === "booking_details" &&
    clarificationAnswer.answer.includes("YYYY-MM-DD") && clarificationAnswer.answer.includes("rivolgiti a un amministratore") && !clarificationAnswer.slots &&
    providerCalls === callsBeforeClarification + 1, "Incomplete booking request did not ask for details safely");
  const clarificationHelp = await api("/api/v1/ai/help", { method: "POST", cookie: carol.cookie, org: orgA.id,
    body: { requestId: clarificationAnswer.requestId } });
  expect(clarificationHelp.status === 404 && (await clarificationHelp.json()).code === "ai_request_not_found",
    "Clarification was registered as a support request");
  const invalidClarification = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id,
    body: { question: "clarify_argomenti_invalidi" } });
  expect(invalidClarification.status === 502 && (await invalidClarification.json()).code === "ai_invalid_tool_call",
    "Clarification accepted unauthorized arguments");
  expect((await testDb.query("SELECT count(*)::int AS count FROM app.appointments WHERE organization_id = $1", [orgA.id])).rows[0].count === 1,
    "Clarification changed appointments");

  const chat = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "Quali sono gli orari di apertura?" } });
  expect(chat.status === 200, `Grounded chat failed: ${chat.status}`);
  const answer = await chat.json();
  expect(answer.answer.includes("09:00") && answer.sources[0]?.id === document.id, "Chat answer or server citation missing");
  const bobChat = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgB.id, body: { question: "Quali sono gli orari di apertura?" } });
  expect(bobChat.status === 200 && (await bobChat.json()).sources.length === 0, "Other tenant saw Alice source");
  const invalidTool = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "tool_non_autorizzato" } });
  expect(invalidTool.status === 502 && (await invalidTool.json()).code === "ai_invalid_tool_call", "Unknown tool was not denied");
  const invalidArguments = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "tool_argomenti_invalidi" } });
  expect(invalidArguments.status === 502 && (await invalidArguments.json()).code === "ai_invalid_tool_call",
    "Tool arguments were not denied");
  for (const [question, code] of [
    ["provider_oversized", "ai_response_too_large"],
    ["provider_malformed", "ai_invalid_response"],
    ["provider_invalid_shape", "ai_invalid_response"],
    ["provider_message_and_tool", "ai_invalid_tool_call"],
    ["provider_two_tools", "ai_invalid_tool_call"],
  ]) {
    const response = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question } });
    expect(response.status === 502 && (await response.json()).code === code, `${question} was not rejected safely`);
  }
  const callsBeforeLimit = providerCalls;
  await testDb.query("UPDATE app.ai_daily_usage SET request_count = 25 WHERE organization_id = $1", [orgA.id]);
  const limited = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "Orari?" } });
  expect(limited.status === 429 && providerCalls === callsBeforeLimit, "Daily limit was not enforced before provider");
  const audit = await testDb.query("SELECT status, source_count, tool_calls, input_tokens, output_tokens, error_code FROM app.ai_request_audit WHERE organization_id = $1 ORDER BY created_at", [orgA.id]);
  expect(audit.rows.some((row) => row.status === "succeeded" && row.source_count === 1 && row.tool_calls === 1), "Successful audit missing");
  expect(audit.rows.some((row) => row.status === "failed"), "Failed audit missing");
  for (const code of ["ai_response_too_large", "ai_invalid_response", "ai_invalid_tool_call"]) {
    expect(audit.rows.some((row) => row.status === "failed" && row.error_code === code), `Failed provider response was not audited: ${code}`);
  }
  try {
    await runtimeDb.query("INSERT INTO app.knowledge_documents (organization_id, title, body, created_by_user_id, updated_by_user_id) VALUES ($1, 'Cross', 'Denied', $2, $2)", [orgA.id, bob.id]);
    throw new Error("Cross-tenant knowledge FK accepted foreign user");
  } catch (error) {
    if (error.code !== "23503") throw error;
  }
  const aliceBeforeDenials = (await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [alice.id])).rows[0].request_count;
  const carolBeforeDenials = (await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [carol.id])).rows[0].request_count;
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: carol.cookie, org: orgA.id, body: { title: "No", body: "No" } })).status === 403, "Member bypassed knowledge role check");
  expect((await api("/api/v1/organizations/current/memberships", { method: "POST", cookie: alice.cookie, org: orgB.id, body: { userId: carol.id, role: "member" } })).status === 404, "Cross-tenant member write was not denied");
  expect((await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [alice.id])).rows[0].request_count === aliceBeforeDenials, "Cross-tenant denial consumed user quota");
  expect((await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [carol.id])).rows[0].request_count === carolBeforeDenials,
    "Role denial consumed user quota");

  await testDb.query("UPDATE app.app_user_limits SET request_count = 59 WHERE user_id = $1", [alice.id]);
  const simultaneous = await Promise.all([
    api("/api/v1/organizations", { method: "POST", cookie: alice.cookie, body: { name: "", timeZone: "Europe/Rome" } }),
    api("/api/v1/knowledge", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { title: "", body: "" } }),
  ]);
  expect(simultaneous.filter((response) => response.status === 429).length === 1 && simultaneous.filter((response) => response.status === 422).length === 1, "Concurrent writes bypassed the user limit");
  const limitedRoutes = [
    ["/api/v1/organizations", undefined, { name: "Limited", timeZone: "Europe/Rome" }],
    ["/api/v1/organizations/current/memberships", orgA.id, { userId: bob.id, role: "admin" }],
    ["/api/v1/knowledge", orgA.id, { title: "Limited", body: "Limited" }],
    [`/api/v1/knowledge/${document.id}`, orgA.id, { status: "draft" }],
    ["/api/v1/ai/chat", orgA.id, { question: "Orari?" }],
    ["/api/v1/ai/help", orgA.id, { requestId: missingAnswer.requestId }],
    [`/api/v1/ai/help/${helpId}`, orgA.id, { status: "resolved" }],
  ];
  const callsAtLimit = providerCalls;
  for (const [path, org, body] of limitedRoutes) {
    const response = await api(path, { method: path.includes(`/knowledge/${document.id}`) || path.includes(`/ai/help/${helpId}`) ? "PATCH" : "POST", cookie: alice.cookie, org, body });
    expect(response.status === 429 && (await response.json()).code === "app_user_rate_limited", `User limit missing on ${path}`);
  }
  expect(providerCalls === callsAtLimit, "User-limited request reached provider");
  expect((await api("/api/v1/knowledge", { cookie: alice.cookie, org: orgA.id })).status === 200, "Read consumed write quota");
  expect((await api("/api/v1/organizations", { cookie: alice.cookie })).status === 200, "Organization read consumed write quota");
  expect((await api("/api/v1/organizations/current/memberships", { method: "POST", cookie: carol.cookie, org: orgA.id, body: { userId: bob.id, role: "admin" } })).status === 403, "Rate limit masked role denial");
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: alice.cookie, org: orgB.id, body: { title: "No", body: "No" } })).status === 404, "Rate limit masked tenant denial");

  await testDb.query("INSERT INTO app.memberships (organization_id, user_id, role, added_by_user_id) VALUES ($1, $2, 'admin', $3)", [orgA.id, bob.id, alice.id]);
  await testDb.query("UPDATE app.app_user_limits SET request_count = 60 WHERE user_id = $1", [bob.id]);
  for (const org of [orgA.id, orgB.id]) {
    const response = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org, body: { question: "Orari?" } });
    expect(response.status === 429 && (await response.json()).code === "app_user_rate_limited", "Organization switch bypassed user limit");
  }
  await testDb.query("UPDATE app.app_user_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE user_id = $1", [alice.id]);
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { title: "", body: "" } })).status === 422, "Expired user window did not reset");
  const reset = await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [alice.id]);
  expect(reset.rows[0]?.request_count === 1, "Reset user window count is incorrect");
  await testDb.query("UPDATE app.app_user_limits SET window_started_at = CURRENT_TIMESTAMP - INTERVAL '49 hours' WHERE user_id = $1", [bob.id]);
  const pruned = spawnSync(process.execPath, [fileURLToPath(new URL("prune-app-user-limits.mjs", import.meta.url))], {
    cwd, env: { ...process.env, DATABASE_URL: testRuntimeUrl.toString() }, stdio: "pipe",
  });
  expect(pruned.status === 0 && !(await testDb.query("SELECT 1 FROM app.app_user_limits WHERE user_id = $1", [bob.id])).rows.length, `User pruning failed: ${pruned.stderr?.toString()}`);
  console.log("AI Core integration: published-only knowledge, roles, tenant deny, AI quota and global user limits passed (mock provider)");
} finally {
  await stopProcess(server);
  if (provider) await new Promise((resolve) => provider.close(resolve));
  await runtimeDb.end().catch(() => undefined);
  await testDb.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
}
