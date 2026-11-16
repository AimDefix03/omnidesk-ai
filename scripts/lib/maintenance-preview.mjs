export async function previewMaintenance(client, organizationId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId ?? "")) {
    throw new Error("Invalid retention organization");
  }
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const role = (await client.query(`SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls AS elevated
      FROM pg_roles WHERE rolname = current_user`)).rows[0];
    if (!role || role.elevated) throw new Error("Use restricted retention credentials");
    const result = await client.query(`WITH candidates AS MATERIALIZED (
      SELECT a.id FROM app.appointments a WHERE a.organization_id = $1
        AND a.starts_at < CURRENT_TIMESTAMP
        AND ((a.status = 'confirmed' AND a.ends_at < CURRENT_TIMESTAMP - INTERVAL '90 days')
          OR (a.status = 'cancelled' AND a.cancelled_at < CURRENT_TIMESTAMP - INTERVAL '90 days'))
    ) SELECT EXISTS(SELECT 1 FROM app.organizations WHERE id = $1) AS organization_exists,
      CURRENT_TIMESTAMP AS as_of,
      (SELECT count(*)::integer FROM candidates) AS candidate_count,
      (SELECT count(*)::integer FROM candidates c WHERE EXISTS (
        SELECT 1 FROM app.outbox_events e WHERE e.organization_id = $1 AND e.appointment_id = c.id
          AND e.status IN ('pending', 'processing'))) AS blocked_count`, [organizationId]);
    const row = result.rows[0];
    if (!row.organization_exists) throw new Error("Retention organization not found");
    await client.query("COMMIT");
    return { mode: "preview", asOf: row.as_of.toISOString(), candidateCount: row.candidate_count,
      blockedCount: row.blocked_count, withoutPendingNotificationCount: row.candidate_count - row.blocked_count };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
