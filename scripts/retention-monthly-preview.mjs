import pg from "pg";

const organizationId = process.env.RETENTION_ORGANIZATION_ID;
if (!organizationId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId)) {
  console.error("RETENTION_ORGANIZATION_ID must be a UUID");
  process.exit(64);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(78);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  const result = await client.query(
    `WITH scoped AS (
       SELECT date_trunc('month', a.starts_at AT TIME ZONE o.time_zone) AS month_start_local,
              a.status, o.time_zone
         FROM app.appointments a
         JOIN app.organizations o ON o.id = a.organization_id
        WHERE a.organization_id = $1
     )
     SELECT to_char(month_start_local, 'YYYY-MM') AS month,
            status, count(*)::integer AS count
       FROM scoped
      WHERE ((month_start_local + INTERVAL '1 month') AT TIME ZONE time_zone) <= CURRENT_TIMESTAMP - INTERVAL '90 days'
        AND ((month_start_local + INTERVAL '13 months') AT TIME ZONE time_zone) > CURRENT_TIMESTAMP
      GROUP BY month_start_local, status
     HAVING count(*) >= 5
      ORDER BY month_start_local, status`,
    [organizationId],
  );
  const asOf = (await client.query("SELECT CURRENT_TIMESTAMP AS as_of")).rows[0].as_of.toISOString();
  await client.query("COMMIT");
  console.log(JSON.stringify({ asOf, retentionMonths: 12, minimumGroupSize: 5, groups: result.rows }));
} finally {
  await client.end();
}
