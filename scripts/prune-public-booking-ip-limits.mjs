import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  const result = await client.query(
    "DELETE FROM app.public_booking_ip_limits WHERE window_started_at < CURRENT_TIMESTAMP - INTERVAL '48 hours'",
  );
  console.log(`Expired public booking IP counters removed: ${result.rowCount ?? 0}`);
} finally {
  await client.end();
}
