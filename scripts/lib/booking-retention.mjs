// Local rehearsal only. Deployment requires a dedicated role and stopped workers.
export async function rehearseBookingRetention(client, organizationId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId ?? "")) {
    throw new Error("Invalid retention organization");
  }
  const database = (await client.query("SELECT current_database() AS name")).rows[0].name;
  if (!/^omnidesk_retention_test_[0-9a-f]{12}$/.test(database)) {
    throw new Error("Retention rehearsal requires an isolated test database");
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [organizationId]);
    const organization = (await client.query("SELECT time_zone FROM app.organizations WHERE id = $1 FOR SHARE", [organizationId])).rows[0];
    if (!organization) throw new Error("Retention organization not found");
    const zone = organization.time_zone;
    // Lock source rows and their events before checking the pending state.
    const candidates = (await client.query(`SELECT id FROM app.appointments
      WHERE organization_id = $1 AND starts_at < CURRENT_TIMESTAMP
        AND ((status = 'confirmed' AND ends_at < CURRENT_TIMESTAMP - INTERVAL '90 days')
          OR (status = 'cancelled' AND cancelled_at < CURRENT_TIMESTAMP - INTERVAL '90 days'))
      ORDER BY id FOR UPDATE`, [organizationId])).rows.map((row) => row.id);
    await client.query(`SELECT id FROM app.outbox_events
      WHERE organization_id = $1 AND appointment_id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [organizationId, candidates]);
    const ready = (await client.query(`SELECT a.id FROM app.appointments a
      WHERE a.organization_id = $1 AND a.id = ANY($2::uuid[]) AND NOT EXISTS (
        SELECT 1 FROM app.outbox_events e WHERE e.organization_id = a.organization_id
          AND e.appointment_id = a.id AND e.status IN ('pending', 'processing'))`, [organizationId, candidates])).rows.map((row) => row.id);
    await client.query(`DELETE FROM app.outbox_events WHERE organization_id = $1 AND appointment_id = ANY($2::uuid[])`, [organizationId, ready]);
    await client.query(`DELETE FROM app.booking_idempotency WHERE organization_id = $1 AND appointment_id = ANY($2::uuid[])`, [organizationId, ready]);
    await client.query(`WITH removed AS (
      DELETE FROM app.appointments WHERE organization_id = $1 AND id = ANY($2::uuid[])
      RETURNING starts_at, status
    ) INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count)
      SELECT $1, date_trunc('month', starts_at AT TIME ZONE $3)::date, status, count(*)::integer
      FROM removed GROUP BY 2, 3
      ON CONFLICT (organization_id, month, status) DO UPDATE
        SET booking_count = app.booking_monthly_pending.booking_count + EXCLUDED.booking_count`, [organizationId, ready, zone]);
    // Publish only whole months with no individual source rows left, in either state.
    const months = (await client.query(`SELECT DISTINCT p.month::text AS month FROM app.booking_monthly_pending p
      WHERE p.organization_id = $1
        AND ((p.month + INTERVAL '1 month') AT TIME ZONE $2) <= CURRENT_TIMESTAMP - INTERVAL '90 days'
        AND NOT EXISTS (SELECT 1 FROM app.appointments a WHERE a.organization_id = p.organization_id
          AND date_trunc('month', a.starts_at AT TIME ZONE $2)::date = p.month)`, [organizationId, zone])).rows.map((row) => row.month);
    await client.query(`INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count)
      SELECT organization_id, month, status, booking_count FROM app.booking_monthly_pending
      WHERE organization_id = $1 AND month = ANY($2::date[]) AND booking_count >= 5
        AND ((month + INTERVAL '13 months') AT TIME ZONE $3) > CURRENT_TIMESTAMP
      ON CONFLICT (organization_id, month, status) DO UPDATE
        SET booking_count = app.booking_monthly_history.booking_count + EXCLUDED.booking_count`, [organizationId, months, zone]);
    await client.query(`DELETE FROM app.booking_monthly_pending WHERE organization_id = $1
      AND (month = ANY($2::date[]) OR ((month + INTERVAL '13 months') AT TIME ZONE $3) <= CURRENT_TIMESTAMP)`, [organizationId, months, zone]);
    await client.query(`DELETE FROM app.booking_monthly_history WHERE organization_id = $1
      AND ((month + INTERVAL '13 months') AT TIME ZONE $2) <= CURRENT_TIMESTAMP`, [organizationId, zone]);
    await client.query("COMMIT");
    return { removedCount: ready.length, blockedCount: candidates.length - ready.length };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
