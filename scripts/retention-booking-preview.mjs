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
    `WITH candidates AS MATERIALIZED (
       SELECT a.organization_id, a.id, a.public_booking_link_id
         FROM app.appointments a
        WHERE a.organization_id = $1
          AND a.customer_anonymized_at IS NULL
          AND ((a.status = 'confirmed' AND a.ends_at < CURRENT_TIMESTAMP - INTERVAL '90 days')
            OR (a.status = 'cancelled' AND a.cancelled_at < CURRENT_TIMESTAMP - INTERVAL '90 days'))
     )
     SELECT CURRENT_TIMESTAMP AS as_of,
       (SELECT count(*)::integer FROM candidates) AS candidate_count,
       (SELECT count(DISTINCT c.id)::integer FROM candidates c
         JOIN app.outbox_events e ON e.organization_id = c.organization_id AND e.appointment_id = c.id
        WHERE e.status IN ('pending', 'processing')) AS pending_notification_count,
       (SELECT count(*)::integer FROM candidates c
         JOIN app.booking_idempotency b ON b.organization_id = c.organization_id AND b.appointment_id = c.id)
         AS idempotency_record_count,
       (SELECT count(*)::integer FROM candidates c
         JOIN app.outbox_events e ON e.organization_id = c.organization_id AND e.appointment_id = c.id)
         AS outbox_event_count,
       (SELECT count(*)::integer FROM candidates c
         JOIN app.outbox_events e ON e.organization_id = c.organization_id AND e.appointment_id = c.id
        WHERE e.external_id IS NOT NULL) AS external_delivery_id_count,
       (SELECT count(*)::integer FROM candidates WHERE public_booking_link_id IS NOT NULL)
         AS linked_appointment_count,
       (SELECT count(DISTINCT public_booking_link_id)::integer FROM candidates)
         AS public_link_count,
       (SELECT count(DISTINCT c.public_booking_link_id)::integer FROM candidates c
        WHERE c.public_booking_link_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM app.appointments other
           WHERE other.organization_id = c.organization_id
             AND other.public_booking_link_id = c.public_booking_link_id
             AND NOT EXISTS (SELECT 1 FROM candidates included WHERE included.id = other.id)
        )) AS shared_public_link_count`,
    [organizationId],
  );
  await client.query("COMMIT");
  const row = result.rows[0];
  console.log(JSON.stringify({
    asOf: row.as_of.toISOString(),
    candidateCount: row.candidate_count,
    pendingNotificationCount: row.pending_notification_count,
    withoutPendingNotificationCount: row.candidate_count - row.pending_notification_count,
    idempotencyRecordCount: row.idempotency_record_count,
    outboxEventCount: row.outbox_event_count,
    externalDeliveryIdCount: row.external_delivery_id_count,
    linkedAppointmentCount: row.linked_appointment_count,
    publicLinkCount: row.public_link_count,
    sharedPublicLinkCount: row.shared_public_link_count,
  }));
} finally {
  await client.end();
}
