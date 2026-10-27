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
    let result;
    if (input.tool_choice === "required") {
      const question = input.input.find((item) => item.role === "user")?.content;
      result = { output: [{ type: "function_call", name: question === "tool_non_autorizzato" ? "create_booking" : "lookup_business_info", call_id: "call_test", arguments: "{}" }], usage: { input_tokens: 10, output_tokens: 5 } };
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

  async function api(path, { method = "GET", cookie, org, body } = {}) {
    return fetch(`${origin}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(org ? { "x-organization-id": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(method === "GET" ? {} : { origin }) }, body: body ? JSON.stringify(body) : undefined });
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

  const chat = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "Quali sono gli orari di apertura?" } });
  expect(chat.status === 200, `Grounded chat failed: ${chat.status}`);
  const answer = await chat.json();
  expect(answer.answer.includes("09:00") && answer.sources[0]?.id === document.id, "Chat answer or server citation missing");
  const bobChat = await api("/api/v1/ai/chat", { method: "POST", cookie: bob.cookie, org: orgB.id, body: { question: "Quali sono gli orari di apertura?" } });
  expect(bobChat.status === 200 && (await bobChat.json()).sources.length === 0, "Other tenant saw Alice source");
  const invalidTool = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "tool_non_autorizzato" } });
  expect(invalidTool.status === 502 && (await invalidTool.json()).code === "ai_invalid_tool_call", "Unknown tool was not denied");
  const callsBeforeLimit = providerCalls;
  await testDb.query("UPDATE app.ai_daily_usage SET request_count = 25 WHERE organization_id = $1", [orgA.id]);
  const limited = await api("/api/v1/ai/chat", { method: "POST", cookie: alice.cookie, org: orgA.id, body: { question: "Orari?" } });
  expect(limited.status === 429 && providerCalls === callsBeforeLimit, "Daily limit was not enforced before provider");
  const audit = await testDb.query("SELECT status, source_count, tool_calls, input_tokens, output_tokens FROM app.ai_request_audit WHERE organization_id = $1 ORDER BY created_at", [orgA.id]);
  expect(audit.rows.some((row) => row.status === "succeeded" && row.source_count === 1 && row.tool_calls === 1), "Successful audit missing");
  expect(audit.rows.some((row) => row.status === "failed"), "Failed audit missing");
  try {
    await runtimeDb.query("INSERT INTO app.knowledge_documents (organization_id, title, body, created_by_user_id, updated_by_user_id) VALUES ($1, 'Cross', 'Denied', $2, $2)", [orgA.id, bob.id]);
    throw new Error("Cross-tenant knowledge FK accepted foreign user");
  } catch (error) {
    if (error.code !== "23503") throw error;
  }
  const aliceBeforeDenials = (await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [alice.id])).rows[0].request_count;
  expect((await api("/api/v1/knowledge", { method: "POST", cookie: carol.cookie, org: orgA.id, body: { title: "No", body: "No" } })).status === 403, "Member bypassed knowledge role check");
  expect((await api("/api/v1/organizations/current/memberships", { method: "POST", cookie: alice.cookie, org: orgB.id, body: { userId: carol.id, role: "member" } })).status === 404, "Cross-tenant member write was not denied");
  expect((await testDb.query("SELECT request_count FROM app.app_user_limits WHERE user_id = $1", [alice.id])).rows[0].request_count === aliceBeforeDenials, "Cross-tenant denial consumed user quota");
  expect(!(await testDb.query("SELECT 1 FROM app.app_user_limits WHERE user_id = $1", [carol.id])).rows.length, "Role denial consumed user quota");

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
  ];
  const callsAtLimit = providerCalls;
  for (const [path, org, body] of limitedRoutes) {
    const response = await api(path, { method: path.includes(`/knowledge/${document.id}`) ? "PATCH" : "POST", cookie: alice.cookie, org, body });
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
