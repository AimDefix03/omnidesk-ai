import { randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("MIGRATION_DATABASE_URL is required for the auth spike");
}

const databaseName = `omnidesk_auth_spike_${randomBytes(6).toString("hex")}`;
const testUrl = new URL(databaseUrl);
testUrl.pathname = `/${databaseName}`;
const admin = new pg.Client({ connectionString: databaseUrl });
let adminConnected = false;
let pool;

async function request(auth, path, options = {}) {
  return auth.handler(new Request(`http://localhost:3000/api/auth/${path}`, options));
}

try {
  await admin.connect();
  adminConnected = true;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  pool = new pg.Pool({ connectionString: testUrl.toString() });

  const authOptions = {
    database: pool,
    baseURL: "http://localhost:3000",
    secret: randomBytes(32).toString("hex"),
    emailAndPassword: { enabled: true },
    advanced: { database: { generateId: "uuid" } },
  };
  const setupAuth = betterAuth({
    ...authOptions,
    advanced: { database: { generateId: "uuid", validateSchema: false } },
  });
  const { runMigrations } = await getMigrations(setupAuth.options);
  await runMigrations();
  const auth = betterAuth(authOptions);

  const idColumn = await pool.query(
    "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user' AND column_name = 'id'",
  );
  if (idColumn.rows[0]?.data_type !== "uuid") {
    throw new Error("auth user IDs are not UUIDs");
  }

  const anonymous = await request(auth, "get-session");
  if (anonymous.status !== 200 || (await anonymous.json()) !== null) {
    throw new Error("anonymous request unexpectedly has a session");
  }

  const email = `spike-${randomBytes(6).toString("hex")}@example.invalid`;
  const password = randomBytes(24).toString("base64url");
  const signUp = await request(auth, "sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, name: "Auth Spike" }),
  });
  if (!signUp.ok) {
    throw new Error(`sign-up failed with HTTP ${signUp.status}`);
  }

  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  if (!cookie) {
    throw new Error("sign-up did not issue a session cookie");
  }

  const session = await request(auth, "get-session", {
    headers: { cookie },
  });
  const sessionBody = await session.json();
  if (session.status !== 200 || sessionBody?.user?.email !== email) {
    throw new Error("server could not verify the issued session");
  }

  console.log("Better Auth PostgreSQL spike: UUID user, sign-up and server session passed");
} finally {
  await pool?.end().catch(() => undefined);
  if (adminConnected) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  }
  await admin.end().catch(() => undefined);
}
