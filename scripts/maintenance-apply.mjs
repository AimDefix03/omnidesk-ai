import pg from "pg";

const [flag, confirmOrganization, expectedCount, ...extra] = process.argv.slice(2);
const { RETENTION_EXECUTE_DATABASE_URL: connectionString, RETENTION_ORGANIZATION_ID: organizationId } = process.env;
if (flag !== "--execute" || extra.length || !connectionString ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId ?? "") ||
    confirmOrganization !== organizationId || !/^\d{1,10}$/.test(expectedCount ?? "") ||
    Number(expectedCount) > 2_147_483_647) {
  console.error("Apply requires dedicated credentials and --execute <tenant UUID> <reviewed ready count>");
  process.exit(78);
}

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 120000 });
try {
  await client.connect();
  const { rows: [result] } = await client.query(
    "SELECT removed_count, blocked_count FROM retention.apply_booking_retention($1::uuid, $2::integer)",
    [organizationId, expectedCount],
  );
  console.log(JSON.stringify({ removedCount: result.removed_count, blockedCount: result.blocked_count }));
} catch (error) {
  const messages = {
    "42501": "Retention access denied. Check the execution role and tenant authorization.",
    "22023": "Retention count changed. Run a fresh preview and review the result.",
    "55P03": "Retention could not acquire its locks. Check the maintenance window before retrying.",
  };
  console.error(messages[error.code] ?? "Retention execution failed. Verify database state before retrying.");
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
