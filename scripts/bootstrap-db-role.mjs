import pg from "pg";

const adminUrl = process.env.MIGRATION_DATABASE_URL;
const appPassword = process.env.OMNIDESK_APP_DB_PASSWORD;
if (!adminUrl || !appPassword || appPassword.length < 24) {
  throw new Error("MIGRATION_DATABASE_URL and a 24+ character OMNIDESK_APP_DB_PASSWORD are required");
}

const client = new pg.Client({ connectionString: adminUrl });
try {
  await client.connect();
  const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'omnidesk_app'");
  if (!existing.rows[0]) {
    await client.query("CREATE ROLE omnidesk_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION");
  }
  const statement = await client.query(
    "SELECT format('ALTER ROLE omnidesk_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', $1::text) AS sql",
    [appPassword],
  );
  await client.query(statement.rows[0].sql);
  console.log("PostgreSQL runtime role is ready");
} finally {
  await client.end().catch(() => undefined);
}
