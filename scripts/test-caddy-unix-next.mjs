import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const adminUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error("Database URLs are required");
const name = `omnidesk-unix-next-${randomBytes(5).toString("hex")}`;
const volume = `${name}-socket`;
const originName = `${name}-origin`;
const closedOriginName = `${name}-closed`;
const bookingOriginName = `${name}-booking`;
const proxyName = `${name}-proxy`;
const dbName = `omnidesk_unix_next_${randomBytes(6).toString("hex")}`;
const sourceUrl = new URL(adminUrl);
sourceUrl.pathname = `/${dbName}`;
const appUrl = new URL(runtimeUrl);
appUrl.pathname = `/${dbName}`;
appUrl.hostname = "host.docker.internal";
const admin = new pg.Client({ connectionString: adminUrl });
const db = new pg.Client({ connectionString: sourceUrl.toString() });
const authSecret = randomBytes(32).toString("hex");
const sessionSecret = randomBytes(32).toString("hex");
const bookingSecret = randomBytes(32).toString("hex");
const authHashKey = randomBytes(32).toString("hex");
const bookingHashKey = randomBytes(32).toString("hex");
const token = randomBytes(32).toString("hex");
const resendKey = "test-resend-key-not-real";
const capturedEmail = "/tmp/omnidesk-verification.json";
// Capture the provider request inside the ephemeral origin without sending email.
const resendPreload = `data:text/javascript,${encodeURIComponent(`
  import { writeFile } from "node:fs/promises";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (input !== "https://api.resend.com/emails") return realFetch(input, options);
    await writeFile(${JSON.stringify(capturedEmail)}, options.body, { mode: 0o600 });
    return new Response(null, { status: 202 });
  };
`)}`;
const temp = await mkdtemp(join(tmpdir(), "omnidesk-unix-image-"));
const caddyfile = fileURLToPath(new URL("../ops/Caddyfile.example", import.meta.url));
const startScript = fileURLToPath(new URL("../ops/start-caddy.sh", import.meta.url));
const migrationCli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
let adminConnected = false;

async function docker(...args) {
  const { stdout, stderr } = await exec("docker", args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  return (args[0] === "logs" ? `${stdout}${stderr}` : stdout).trim();
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}
async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if (await check()) return; } catch (error) { lastError = error; }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}
function hash(key, ip) { return createHmac("sha256", key).update(ip).digest("hex"); }

async function startOrigin(container, base, { signUpEnabled, publicBookingEnabled }) {
  await docker("run", "-d", "--name", container, "--user", "10001:20000",
    "--add-host", "host.docker.internal:host-gateway",
    "-v", `${volume}:/run/omnidesk`,
    "-e", `DATABASE_URL=${appUrl.toString()}`, "-e", `BETTER_AUTH_SECRET=${sessionSecret}`,
    "-e", `BETTER_AUTH_URL=${base}`, "-e", "AUTH_VERIFICATION_MODE=resend",
    "-e", `AUTH_SIGN_UP_ENABLED=${signUpEnabled}`,
    "-e", `RESEND_API_KEY=${resendKey}`, "-e", "RESEND_FROM_EMAIL=accesso@example.invalid",
    "-e", "AUTH_RATE_LIMIT_ENABLED=true", "-e", `PUBLIC_BOOKING_ENABLED=${publicBookingEnabled}`,
    "-e", `AUTH_PROXY_SECRET=${authSecret}`, "-e", `AUTH_IP_HASH_KEY=${authHashKey}`,
    "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`, "-e", `PUBLIC_BOOKING_IP_HASH_KEY=${bookingHashKey}`,
    "-e", "OMNIDESK_ORIGIN_SOCKET=/run/omnidesk/origin.sock",
    "-e", "OMNIDESK_ORIGIN_SOCKET_MODE=0660", name,
    "node", "--import", resendPreload, "scripts/local-origin.mjs");
}

async function verificationLink(container, email, base) {
  const message = JSON.parse(await docker("exec", container, "cat", capturedEmail));
  assert.deepEqual(message.to, [email]);
  const link = new URL(message.text.match(/https:\/\/\S+/)?.[0]);
  assert.equal(link.origin, base);
  assert.equal(link.pathname, "/api/auth/verify-email");
  assert(link.searchParams.get("token"), "Verification email did not contain a signed token");
  return link;
}

function sessionCookie(response) {
  const cookie = response.headers["set-cookie"]?.find((value) =>
    value.startsWith("__Secure-better-auth.session_token=") && /;\s*Secure(?:;|$)/i.test(value));
  assert(cookie, "Verified sign-in through Caddy did not set a Secure session cookie");
  return cookie.split(";", 1)[0];
}

function throughCaddy(port, ca, path, { headers = {}, body, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: "127.0.0.1", port, servername: "localhost", ca, rejectUnauthorized: true, path,
      method: body === undefined ? "GET" : "POST",
      headers: { host: `localhost:${port}`, ...headers },
      agent: false, timeout,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("HTTPS request to Caddy timed out")));
    request.end(body);
  });
}

try {
  const invalidMode = spawnSync(process.execPath, [fileURLToPath(new URL("local-origin.mjs", import.meta.url))], {
    cwd: root, encoding: "utf8", env: { ...process.env,
      OMNIDESK_ORIGIN_SOCKET: "/tmp/omnidesk-invalid-mode.sock", OMNIDESK_ORIGIN_SOCKET_MODE: "0777" },
  });
  assert.equal(invalidMode.status, 1, "Origin accepted an unsafe socket mode");
  assert(invalidMode.stderr.includes("OMNIDESK_ORIGIN_SOCKET_MODE must be 0600 or 0660"));
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await db.connect();
  const migration = spawnSync(process.execPath, [migrationCli, "up", "-m", "db/migrations", "--migrations-schema", "public"], {
    cwd: root, env: { ...process.env, DATABASE_URL: sourceUrl.toString() }, stdio: "ignore",
  });
  assert(!migration.error && migration.status === 0, "Unix Caddy/Next test migrations failed");
  await db.query(await readFile(new URL("../ops/pilot-single-organization.sql", import.meta.url), "utf8"));

  // The image receives only committed source files. Local .env files and other ignored files never enter Docker's build context.
  const archive = spawnSync("git", ["archive", "HEAD"], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  assert(!archive.error && archive.status === 0, "Could not archive tracked source");
  const listing = spawnSync("tar", ["-tf", "-"], { input: archive.stdout, encoding: "utf8" });
  assert(!listing.error && listing.status === 0, "Could not inspect source archive");
  assert(!listing.stdout.split("\n").some((path) => /(^|\/)\.env(\..+)?$/.test(path) && !path.endsWith(".env.example")),
    "Source archive contains an environment file");
  const extracted = spawnSync("tar", ["-x", "-C", temp], { input: archive.stdout });
  assert(!extracted.error && extracted.status === 0, "Could not extract tracked source");
  // Include the current origin source when this test is run before committing the permission change.
  await copyFile(join(root, "scripts/local-origin.mjs"), join(temp, "scripts/local-origin.mjs"));
  await writeFile(join(temp, "Dockerfile"), [
    "FROM node:24-alpine", "WORKDIR /app", "COPY package.json package-lock.json ./", "RUN npm ci",
    "COPY . .", "RUN npm run build", "CMD [\"node\", \"scripts/local-origin.mjs\"]", "",
  ].join("\n"));
  await docker("build", "-q", "-t", name, temp);
  await docker("volume", "create", volume);
  await docker("run", "--rm", "-v", `${volume}:/run/omnidesk`, "node:24-alpine", "sh", "-c",
    "chown 10001:20000 /run/omnidesk && chmod 750 /run/omnidesk");

  const port = await freePort();
  const base = `https://localhost:${port}`;
  await startOrigin(originName, base, { signUpEnabled: true, publicBookingEnabled: false });
  await waitFor(async () => {
    const state = await docker("inspect", "--format", "{{.State.Running}}", originName);
    if (state !== "true") throw new Error("Next container exited");
    return (await docker("exec", originName, "node", "-e",
      "const f=require('node:fs');const d=f.statSync('/run/omnidesk');const s=f.statSync('/run/omnidesk/origin.sock');process.exit(s.isSocket()&&s.uid===10001&&s.gid===20000&&(s.mode&0o777)===0o660&&d.uid===10001&&d.gid===20000&&(d.mode&0o777)===0o750?0:1)")) === "";
  }, "group-restricted Next Unix socket");
  assert.equal(await docker("port", originName), "", "Next exposed a TCP port");
  await docker("run", "--rm", "--user", "10003:30000", "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e",
    "const n=require('node:net');const c=n.connect('/run/omnidesk/origin.sock');c.on('connect',()=>process.exit(2));c.on('error',e=>process.exit(e.code==='EACCES'?0:1))");

  await docker("run", "-d", "--name", proxyName, "--user", "10002:20000",
    "-p", `127.0.0.1:${port}:${port}`, "-v", `${volume}:/run/omnidesk`,
    "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro`, "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`,
    "-e", `OMNIDESK_SITE_ADDRESS=localhost:${port}`, "-e", `AUTH_PROXY_SECRET=${authSecret}`,
    "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`,
    "-e", "XDG_CONFIG_HOME=/tmp/caddy-config", "-e", "XDG_DATA_HOME=/tmp/caddy-data",
    "caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh");
  assert.equal(await docker("port", proxyName, `${port}/tcp`), `127.0.0.1:${port}`,
    "Pilot Caddy port was not restricted to loopback");
  let ca;
  await waitFor(async () => {
    ca = await docker("exec", proxyName, "cat", "/tmp/caddy-data/caddy/pki/authorities/local/root.crt");
    return ca.includes("BEGIN CERTIFICATE");
  }, "Caddy local CA");
  const request = (path, options) => throughCaddy(port, ca, path, options);
  const healthy = async () => (await request("/", { timeout: 1000 })).status === 200;
  await waitFor(healthy, "Caddy HTTPS to Next over Unix");
  await docker("exec", originName, "sh", "-c",
    "output=$(timeout 20s node scripts/local-origin.mjs 2>&1); status=$?; if [ \"$status\" -ne 0 ] && printf '%s' \"$output\" | grep -q 'Origin socket is already active'; then exit 0; fi; printf '%s' \"$output\" | grep -E 'Origin socket|EADDRINUSE|Error' | head -n 3; exit 1");
  assert(await healthy(), "A second origin process disrupted the active socket");

  const directCode = `const h=require('node:http');const r=h.request({socketPath:'/run/omnidesk/origin.sock',path:'/api/auth/sign-up/email',method:'POST',headers:{origin:${JSON.stringify(base)},'content-type':'application/json'}},x=>{x.resume();x.on('end',()=>process.exit(x.statusCode===403?0:1))});r.on('error',()=>process.exit(2));r.end(JSON.stringify({name:'Direct',email:'direct@example.invalid',password:'password-12345'}));`;
  await docker("exec", originName, "node", "-e", directCode);

  const email = `unix-${randomBytes(5).toString("hex")}@example.invalid`;
  const credentials = { email, password: randomBytes(20).toString("base64url") };
  const postJson = (path, body, headers) => request(path, {
    headers: { origin: base, "content-type": "application/json", ...headers },
    body: JSON.stringify(body), timeout: 10000,
  });
  const authPost = (route, body, headers) => postJson(`/api/auth/${route}`, body, headers);
  const signup = await authPost("sign-up/email", { name: "Unix Test", ...credentials }, {
    "x-auth-client-ip": "203.0.113.99", "x-auth-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99",
  });
  assert.equal(signup.status, 200, `Signup over Unix returned ${signup.status}`);
  const account = JSON.parse(signup.body);
  assert(account.user.id, "Signup over Unix did not create a user");
  assert.equal(account.token, null);
  assert.equal(signup.headers["set-cookie"], undefined);
  const authRows = await db.query("SELECT ip_hash FROM app.auth_ip_limits WHERE action = 'sign-up'");
  assert.equal(authRows.rowCount, 1);
  assert.notEqual(authRows.rows[0].ip_hash, hash(authHashKey, "203.0.113.99"));

  const link = await verificationLink(originName, email, base);

  const denied = await authPost("sign-in/email", credentials);
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).code, "EMAIL_NOT_VERIFIED");
  assert.equal(denied.headers["set-cookie"], undefined);
  assert.equal((await request(link.pathname + link.search)).status, 302);
  const signedIn = await authPost("sign-in/email", credentials);
  assert.equal(signedIn.status, 200);
  const ownerCookie = sessionCookie(signedIn);
  const organizationPath = "/api/v1/organizations";
  const createdOrg = await postJson(organizationPath, { name: "Pilot", timeZone: "Europe/Rome" }, { cookie: ownerCookie });
  assert.equal(createdOrg.status, 201);
  const organizationId = JSON.parse(createdOrg.body).organization.id;
  const ownerHeaders = { cookie: ownerCookie, "x-organization-id": organizationId };

  const memberCredentials = {
    email: `member-${randomBytes(5).toString("hex")}@example.invalid`,
    password: randomBytes(20).toString("base64url"),
  };
  const member = await authPost("sign-up/email", { name: "Pilot Member", ...memberCredentials });
  assert.equal(member.status, 200);
  const memberLink = await verificationLink(originName, memberCredentials.email, base);
  assert.equal((await request(memberLink.pathname + memberLink.search)).status, 302);
  const assigned = await postJson(`${organizationPath}/current/memberships`, {
    userId: JSON.parse(member.body).user.id, role: "member",
  }, ownerHeaders);
  assert.equal(assigned.status, 201);
  const bookingPath = `/api/v1/public/booking/${token}/availability?day=2026-10-28`;
  assert.equal((await request(bookingPath)).status, 404, "Public booking was reachable during pilot onboarding");

  await docker("stop", "-t", "10", originName);
  const stoppedOrigin = await request("/", { timeout: 3000 });
  assert.equal(stoppedOrigin.status, 502, "Caddy did not fail closed while Next was stopped");
  assert.equal(await docker("run", "--rm", "--user", "10001:20000", "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e",
    "const f=require('node:fs');process.exit(f.existsSync('/run/omnidesk/origin.sock')?1:0)"), "",
  "Graceful Next shutdown left a stale socket");
  await startOrigin(closedOriginName, base, { signUpEnabled: false, publicBookingEnabled: false });
  await waitFor(healthy, "Caddy to Next with pilot registration closed");
  await docker("exec", closedOriginName, "node", "-e",
    "const f=require('node:fs');const s=f.statSync('/run/omnidesk/origin.sock');process.exit(s.isSocket()&&s.uid===10001&&s.gid===20000&&(s.mode&0o777)===0o660?0:1)");
  assert.equal((await request(`${organizationPath}/current`, { headers: ownerHeaders })).status, 200,
    "The pilot owner lost access after closing registration");
  const memberSignin = await authPost("sign-in/email", memberCredentials);
  assert.equal(memberSignin.status, 200);
  const memberHeaders = { cookie: sessionCookie(memberSignin), "x-organization-id": organizationId };
  const memberOrg = await request(`${organizationPath}/current`, { headers: memberHeaders });
  assert.equal(memberOrg.status, 200);
  const memberScope = JSON.parse(memberOrg.body).organization;
  assert.equal(memberScope.id, organizationId);
  assert.equal(memberScope.role, "member");
  assert.equal((await request(`${organizationPath}/current/memberships`, { headers: memberHeaders })).status, 403);

  const blockedSignup = await authPost("sign-up/email", {
    name: "Unexpected sign-up", email: "outside@example.invalid", password: randomBytes(20).toString("base64url"),
  });
  assert.equal(blockedSignup.status, 400);
  assert.equal(JSON.parse(blockedSignup.body).code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
  assert.equal(blockedSignup.headers["set-cookie"], undefined);
  await docker("exec", closedOriginName, "test", "!", "-e", capturedEmail);
  const secondOrg = await postJson(organizationPath, { name: "Second", timeZone: "Europe/Rome" }, ownerHeaders);
  assert.equal(secondOrg.status, 409);
  assert.equal(JSON.parse(secondOrg.body).code, "pilot_organization_limit");
  assert.equal((await request(bookingPath)).status, 404);
  const pilotCounts = (await db.query(`SELECT
    (SELECT count(*)::int FROM app.organizations) AS organizations,
    (SELECT count(*)::int FROM public."user") AS users,
    (SELECT count(*)::int FROM app.public_booking_ip_limits) AS booking_requests`)).rows[0];
  assert.deepEqual(pilotCounts, { organizations: 1, users: 2, booking_requests: 0 });

  // Use a new origin with booking enabled only for the proxy guard and crash-recovery checks.
  await docker("stop", "-t", "10", closedOriginName);
  await startOrigin(bookingOriginName, base, { signUpEnabled: false, publicBookingEnabled: true });
  await waitFor(healthy, "Caddy to Next with booking guard");
  const directBookingCode = `const h=require('node:http');h.get({socketPath:'/run/omnidesk/origin.sock',path:${JSON.stringify(bookingPath)}},x=>{x.resume();x.on('end',()=>process.exit(x.statusCode===403?0:1))}).on('error',()=>process.exit(2));`;
  await docker("exec", bookingOriginName, "node", "-e", directBookingCode);
  const booking = await request(bookingPath, { headers: {
    "x-booking-client-ip": "203.0.113.99", "x-booking-proxy-secret": "forged", "x-forwarded-for": "203.0.113.99",
  } });
  assert.equal(booking.status, 404, "Unknown booking link did not return 404");
  assert(booking.headers["cache-control"]?.split(",").every((value) => value.trim() === "no-store"));
  assert(booking.headers["referrer-policy"]?.split(",").every((value) => value.trim() === "no-referrer"));
  const bookingRows = await db.query("SELECT ip_hash FROM app.public_booking_ip_limits");
  assert.equal(bookingRows.rowCount, 1);
  assert.notEqual(bookingRows.rows[0].ip_hash, hash(bookingHashKey, "203.0.113.99"));
  await docker("restart", "-t", "10", proxyName);
  await waitFor(healthy, "restarted Caddy to Next over Unix");
  const bookingAfterRestart = await request(bookingPath);
  assert.equal(bookingAfterRestart.status, 404, "Booking guard changed after Caddy restart");
  await docker("kill", "-s", "KILL", bookingOriginName);
  const crashedOrigin = await request("/", { timeout: 3000 });
  assert.equal(crashedOrigin.status, 502, "Caddy did not fail closed after an abrupt Next exit");
  await docker("run", "--rm", "--user", "10001:20000", "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e",
    "const f=require('node:fs');const s=f.lstatSync('/run/omnidesk/origin.sock');process.exit(s.isSocket()?0:1)");
  await docker("start", bookingOriginName);
  await waitFor(async () => {
    if ((await docker("inspect", "--format", "{{.State.Running}}", bookingOriginName)) !== "true") return false;
    return healthy();
  }, "Next recovery after SIGKILL");
  await docker("exec", bookingOriginName, "node", "-e",
    "const f=require('node:fs');const s=f.statSync('/run/omnidesk/origin.sock');process.exit(s.isSocket()&&s.uid===10001&&s.gid===20000&&(s.mode&0o777)===0o660?0:1)");
  assert.equal((await request(bookingPath)).status, 404,
    "Booking guard changed after abrupt Next restart");
  await docker("kill", "-s", "KILL", bookingOriginName);
  await docker("run", "--rm", "--user", "10001:20000", "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "sh", "-c",
    "rm /run/omnidesk/origin.sock && umask 177 && : > /run/omnidesk/origin.sock");
  await docker("start", bookingOriginName);
  await waitFor(async () => (await docker("inspect", "--format", "{{.State.Status}}", bookingOriginName)) === "exited",
    "origin refusal of a regular file at the socket path");
  assert.equal(await docker("inspect", "--format", "{{.State.ExitCode}}", bookingOriginName), "1",
    "Origin did not report an unsafe socket path as a failed start");
  await docker("run", "--rm", "--user", "10001:20000", "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e",
    "const f=require('node:fs');const s=f.lstatSync('/run/omnidesk/origin.sock');process.exit(s.isFile()?0:1)");
  const proxyLogs = await docker("logs", proxyName);
  assert(proxyLogs.split("\n").some((line) =>
    line.includes('"logger":"http.log.access') && line.includes('"status":302') && line.includes('"method":"GET"')),
  "Caddy did not record the verification redirect in its access log");
  const originLogs = await Promise.all([originName, closedOriginName, bookingOriginName].map((container) => docker("logs", container)));
  const logs = [proxyLogs, ...originLogs].join("\n");
  assert([token, link.searchParams.get("token"), memberLink.searchParams.get("token"), link.pathname,
    ownerCookie, memberHeaders.cookie, sessionSecret, authSecret, bookingSecret, resendKey]
    .every((sensitive) => !logs.includes(sensitive)), "Logs exposed a sensitive path, token or secret");
  console.log("Caddy HTTPS + Next over Unix passed: pilot onboarding and closure, private socket, booking guard, restarts and redacted logs");
} finally {
  await docker("rm", "-f", proxyName, originName, closedOriginName, bookingOriginName).catch(() => undefined);
  await docker("volume", "rm", volume).catch(() => undefined);
  await docker("image", "rm", name).catch(() => undefined);
  await db.end().catch(() => undefined);
  if (adminConnected) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.end().catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}
