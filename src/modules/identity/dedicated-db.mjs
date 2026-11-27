export class DedicatedDatabaseError extends Error {}

/** @param {boolean} required */
export function dedicatedDatabaseConfig(required = false) {
  const systemId = process.env.OMNIDESK_DEDICATED_DB_SYSTEM_ID;
  const databaseName = process.env.OMNIDESK_DEDICATED_DB_NAME;
  if (!required && systemId === undefined && databaseName === undefined) return undefined;
  if (!systemId || !/^-?[1-9][0-9]{0,18}$/.test(systemId) ||
    !databaseName || !/^[a-z][a-z0-9_]{0,62}$/.test(databaseName)) {
    throw new DedicatedDatabaseError("Dedicated database requires a PostgreSQL system ID and database name");
  }
  return { systemId, databaseName };
}

/**
 * @param {import("pg").ClientBase} client
 * @param {{ systemId: string, databaseName: string }} target
 */
export async function verifyDedicatedDatabase(client, target) {
  let profile;
  try {
    ({ rows: [profile] } = await client.query({
      text: `SELECT pg_catalog.current_database() AS database_name, control.system_identifier::text AS system_id,
          CURRENT_USER = SESSION_USER AND SESSION_USER = 'omnidesk_app' AS runtime_login,
          EXISTS (
            SELECT 1 FROM pg_catalog.pg_index i
              WHERE i.indexrelid = pg_catalog.to_regclass('app.pilot_single_organization')
                AND i.indrelid = pg_catalog.to_regclass('app.organizations')
                AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
                AND i.indnkeyatts = 1 AND i.indpred IS NULL
                AND pg_catalog.pg_get_expr(i.indexprs, i.indrelid) = 'true'
          ) AS single_workspace
        FROM pg_catalog.pg_control_system() control`,
      query_timeout: 5000,
    }));
  } catch {
    throw new DedicatedDatabaseError("Could not verify the dedicated PostgreSQL target");
  }
  if (!profile?.runtime_login || profile.system_id !== target.systemId || profile.database_name !== target.databaseName) {
    throw new DedicatedDatabaseError("Dedicated PostgreSQL target does not match its configuration");
  }
  if (!profile.single_workspace) {
    throw new DedicatedDatabaseError("Dedicated PostgreSQL target lacks the single-organization constraint");
  }
}
