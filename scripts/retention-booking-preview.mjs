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
  await client.query("BEGIN TRANSACTION READ ONLY");
  const result = await client.query(
    `SELECT CURRENT_TIMESTAMP AS as_of,
            count(*)::integer AS candidate_count,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM app.outbox_events e
               WHERE e.organization_id = a.organization_id
                 AND e.appointment_id = a.id
                 AND e.status IN ('pending', 'processing')
            ))::integer AS pending_notification_count
       FROM app.appointments a
      WHERE a.organization_id = $1
        AND a.customer_anonymized_at IS NULL
        AND ((a.status = 'confirmed' AND a.ends_at < CURRENT_TIMESTAMP - INTERVAL '90 days')
          OR (a.status = 'cancelled' AND a.cancelled_at < CURRENT_TIMESTAMP - INTERVAL '90 days'))`,
    [organizationId],
  );
  await client.query("COMMIT");
  const row = result.rows[0];
  console.log(JSON.stringify({
    asOf: row.as_of.toISOString(),
    candidateCount: row.candidate_count,
    pendingNotificationCount: row.pending_notification_count,
    withoutPendingNotificationCount: row.candidate_count - row.pending_notification_count,
  }));
} finally {
  await client.end();
}
