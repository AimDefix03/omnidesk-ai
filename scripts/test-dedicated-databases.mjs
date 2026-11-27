import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "pg";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("..", import.meta.url));
const next = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const slug = randomBytes(6).toString("hex");
const databaseName = "omnidesk";
const tenantNames = ["Dedicated A", "Dedicated B"];
const clusters = tenantNames.map((name, index) => ({
  name, project: `omnidesk-db-test-${slug}-${index}`,
  adminPassword: randomBytes(24).toString("hex"),
  runtimePassword: randomBytes(24).toString("hex"),
}));
const clients = [];
const servers = [];

async function compose(cluster, args) {
  try {
    const { stdout } = await exec("docker", ["compose", "-f", "compose.yaml", "-p", cluster.project, ...args], {
      cwd, timeout: 90_000, env: { ...process.env, OMNIDESK_DB_PASSWORD: cluster.adminPassword, OMNIDESK_DB_PORT: "0" },
    });
    return stdout.trim();
  } catch {
    throw new Error(`Docker Compose ${args[0]} failed for an isolated PostgreSQL project`);
  }
}

async function prepare(cluster) {
  await compose(cluster, ["up", "-d", "--wait", "--wait-timeout", "60"]);
  const port = Number((await compose(cluster, ["port", "postgres", "5432"])).match(/^127\.0\.0\.1:(\d+)$/)?.[1]);
  assert(port > 0, "PostgreSQL fixture must publish on loopback");
  cluster.adminUrl = new URL(`postgresql://omnidesk:${cluster.adminPassword}@127.0.0.1:${port}/${databaseName}`);
  cluster.runtimeUrl = new URL(cluster.adminUrl);
  cluster.runtimeUrl.username = "omnidesk_app";
  cluster.runtimeUrl.password = cluster.runtimePassword;
  const env = { ...process.env, MIGRATION_DATABASE_URL: cluster.adminUrl.href, OMNIDESK_APP_DB_PASSWORD: cluster.runtimePassword };
  for (const args of [["scripts/bootstrap-db-role.mjs"], ["scripts/migrate.mjs", "up"]]) {
    try {
      await exec(process.execPath, args, { cwd, env, timeout: 20_000 });
    } catch {
      throw new Error(`Could not run ${args[0]} for the isolated fixture`);
    }
  }
  cluster.admin = await connect(cluster.adminUrl);
  for (const file of ["pilot-single-organization.sql", "dedicated-database.sql"]) {
    await cluster.admin.query(await readFile(new URL(`../ops/${file}`, import.meta.url), "utf8"));
  }
  const { rows: [{ system_id: systemId }] } = await cluster.admin.query(
    "SELECT system_identifier::text AS system_id FROM pg_catalog.pg_control_system()",
  );
  cluster.target = { OMNIDESK_DEDICATED_DB_SYSTEM_ID: systemId, OMNIDESK_DEDICATED_DB_NAME: databaseName };
  cluster.runtime = await connect(cluster.runtimeUrl);
}

async function connect(url) {
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  clients.push(client);
  await client.connect();
  return client;
}

async function verifyRuntime(url, target, expectedError) {
  const env = { ...process.env, DATABASE_URL: url.href, ...target };
  let result;
  try {
    result = await exec(process.execPath, ["scripts/check-db-runtime.mjs", "--dedicated"], { cwd, env, timeout: 15_000 });
  } catch (error) {
    result = error;
  }
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  assert(!output.includes(url.href) && !output.includes(url.password), "Runtime verification logged a connection secret");
  if (expectedError) {
    assert(result.code === 1 && output.includes(expectedError), "Dedicated runtime verification did not reject the invalid target");
  } else {
    assert(!result.code && output.includes("Dedicated PostgreSQL target verified"), "Dedicated runtime verification failed");
  }
}

async function startApp(url, target) {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd, stdio: "ignore",
    env: { ...process.env, ...target, DATABASE_URL: url.href, BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), AUTH_SIGN_UP_ENABLED: "true",
      AUTH_VERIFICATION_MODE: "off", AUTH_RATE_LIMIT_ENABLED: "false", PUBLIC_BOOKING_ENABLED: "false" },
  });
  servers.push(child);
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt += 1) {
    const response = await fetch(origin, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (response?.ok) return origin;
    await delay(200);
  }
  throw new Error("Isolated Next.js origin did not start");
}

function post(origin, path, body, cookie) {
  return fetch(origin + path, {
    method: "POST", headers: { origin, "content-type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
}

try {
  const setup = await Promise.allSettled(clusters.map(prepare));
  for (const result of setup) if (result.status === "rejected") throw result.reason;
  const [first, second] = clusters;
  assert.notEqual(first.target.OMNIDESK_DEDICATED_DB_SYSTEM_ID, second.target.OMNIDESK_DEDICATED_DB_SYSTEM_ID);
  for (const [own, other] of [[first, second], [second, first]]) {
    const wrong = new URL(other.runtimeUrl);
    wrong.password = own.runtimePassword;
    await assert.rejects(connect(wrong), { code: "28P01" });
    await verifyRuntime(own.runtimeUrl, own.target);
    await verifyRuntime(other.runtimeUrl, own.target, "does not match its configuration");
  }
  await verifyRuntime(first.runtimeUrl, { OMNIDESK_DEDICATED_DB_SYSTEM_ID: "", OMNIDESK_DEDICATED_DB_NAME: "" },
    "requires a PostgreSQL system ID and database name");
  await verifyRuntime(first.runtimeUrl, { ...first.target, OMNIDESK_DEDICATED_DB_NAME: "unrelated" }, "does not match its configuration");

  for (const cluster of clusters) {
    const origin = await startApp(cluster.runtimeUrl, cluster.target);
    const data = { name: cluster.name, email: `${cluster.project}@example.invalid`, password: randomBytes(24).toString("hex") };
    const signup = await post(origin, "/api/auth/sign-up/email", data);
    assert.equal(signup.status, 200, "Dedicated Next.js login could not create a synthetic account");
    const cookie = signup.headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");
    const workspace = await post(origin, "/api/v1/organizations", { name: cluster.name, timeZone: "Europe/Rome" }, cookie);
    assert.equal(workspace.status, 201, "Dedicated Next.js origin could not create its first workspace");
    cluster.organizationId = (await workspace.json()).organization.id;
  }
  for (const [own, other] of [[first, second], [second, first]]) {
    const visible = await own.runtime.query("SELECT id, name FROM app.organizations");
    assert.deepEqual(visible.rows, [{ id: own.organizationId, name: own.name }]);
    const modified = await own.runtime.query("UPDATE app.organizations SET name = $2 WHERE id = $1", [other.organizationId, "Denied"]);
    assert.equal(modified.rowCount, 0, "An isolated connection changed a foreign workspace");
    await assert.rejects(own.runtime.query("INSERT INTO app.organizations (name, time_zone) VALUES ('Denied', 'Europe/Rome')"), { code: "23505" });
  }

  const wrongOrigin = await startApp(second.runtimeUrl, first.target);
  const email = "wrong-origin@example.invalid";
  const denied = await post(wrongOrigin, "/api/auth/sign-up/email", { name: "Wrong origin", email, password: randomBytes(24).toString("hex") });
  assert.equal(denied.status, 500, "Next.js did not reject a connection to the wrong PostgreSQL cluster");
  const stored = await second.admin.query('SELECT 1 FROM public."user" WHERE email = $1', [email]);
  assert.equal(stored.rowCount, 0, "The misconfigured origin wrote to another cluster");

  await second.admin.query("DROP INDEX app.pilot_single_organization");
  await second.admin.query("CREATE UNIQUE INDEX pilot_single_organization ON app.organizations (id)");
  await verifyRuntime(second.runtimeUrl, second.target, "lacks the single-organization constraint");
  console.log("Dedicated PostgreSQL: distinct clusters and credentials, cross-workspace reads and writes isolated, wrong Next target denied");
} finally {
  await Promise.allSettled(servers.map(async (server) => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const closed = once(server, "exit");
    server.kill("SIGTERM");
    await closed;
  }));
  await Promise.allSettled(clients.map((client) => client.end()));
  const cleanup = await Promise.allSettled(clusters.map((cluster) => compose(cluster, ["down", "--volumes"])));
  if (cleanup.some(({ status }) => status === "rejected")) {
    console.error("Could not remove a temporary PostgreSQL project");
    process.exitCode = 1;
  }
}
