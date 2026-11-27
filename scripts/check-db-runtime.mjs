import { Client } from "pg";
import { DedicatedDatabaseError, dedicatedDatabaseConfig, verifyDedicatedDatabase } from "../src/modules/identity/dedicated-db.mjs";

const expectedTablePrivileges = new Map([
  ["app.ai_daily_usage", "SELECT,INSERT,UPDATE"],
  ["app.ai_help_requests", "SELECT,INSERT,UPDATE"],
  ["app.ai_request_audit", "SELECT,INSERT,UPDATE"],
  ["app.app_user_limits", "SELECT,INSERT,UPDATE,DELETE"],
  ["app.appointments", "SELECT,INSERT"],
  ["app.auth_ip_limits", "SELECT,INSERT,UPDATE,DELETE"],
  ["app.booking_idempotency", "SELECT,INSERT"],
  ["app.booking_monthly_history", "SELECT"],
  ["app.booking_monthly_pending", ""],
  ["app.booking_user_limits", "SELECT,INSERT,UPDATE,DELETE"],
  ["app.inventory_movements", "SELECT"],
  ["app.inventory_products", "SELECT"],
  ["app.inventory_variants", "SELECT"],
  ["app.knowledge_documents", "SELECT,INSERT,UPDATE"],
  ["app.memberships", "SELECT,INSERT"],
  ["app.organizations", "SELECT,INSERT"],
  ["app.outbox_events", "SELECT,INSERT,UPDATE"],
  ["app.public_booking_ip_limits", "SELECT,INSERT,UPDATE,DELETE"],
  ["app.public_booking_links", "SELECT,INSERT,UPDATE"],
  ["app.services", "SELECT,INSERT"],
  ["app.staff", "SELECT,INSERT,UPDATE"],
  ["app.staff_closures", "SELECT,INSERT,DELETE"],
  ["app.staff_services", "SELECT,INSERT"],
  ["app.team_invitations", "SELECT"],
  ["app.weekly_hours", "SELECT,INSERT,DELETE"],
  ["public.account", "SELECT,INSERT,UPDATE,DELETE"],
  ["public.pgmigrations", ""],
  ["public.session", "SELECT,INSERT,UPDATE,DELETE"],
  ["public.user", "SELECT,INSERT,UPDATE,DELETE"],
  ["public.verification", "SELECT,INSERT,UPDATE,DELETE"],
]);

const expectedColumnPrivileges = new Map([
  ["app.appointments", [
    "UPDATE:cancelled_at", "UPDATE:cancelled_by_user_id", "UPDATE:ends_at", "UPDATE:starts_at",
    "UPDATE:status", "UPDATE:updated_at", "UPDATE:version",
  ]],
  ["app.booking_idempotency", ["UPDATE:appointment_id"]],
  ["app.inventory_movements", [
    "INSERT:actor_user_id", "INSERT:delta", "INSERT:operation_id", "INSERT:organization_id", "INSERT:quantity_after", "INSERT:variant_id",
  ]],
  ["app.inventory_products", ["INSERT:name", "INSERT:organization_id", "UPDATE:name"]],
  ["app.inventory_variants", ["INSERT:name", "INSERT:organization_id", "INSERT:product_id", "INSERT:sku", "UPDATE:name", "UPDATE:quantity", "UPDATE:sku"]],
  ["app.memberships", ["UPDATE:access_version", "UPDATE:revoked_at", "UPDATE:role"]],
  ["app.organizations", ["UPDATE:enabled_modules", "UPDATE:name", "UPDATE:settings_version", "UPDATE:time_zone"]],
  ["app.team_invitations", [
    "INSERT:created_by_user_id", "INSERT:expires_at", "INSERT:organization_id", "INSERT:recipient_email", "INSERT:role", "INSERT:token_hash",
    "UPDATE:accepted_at", "UPDATE:accepted_by_user_id", "UPDATE:revoked_at",
  ]],
]);

class PermissionError extends Error {}

async function verifyRuntime(client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query("SET LOCAL search_path = pg_catalog");
  const { rows: [role] } = await client.query(`SELECT
      current_user = session_user AND session_user = 'omnidesk_app' AS expected_login,
      rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS restricted,
      NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS standalone,
      NOT has_database_privilege(current_database(), 'CREATE') AS database_restricted
    FROM pg_roles r WHERE rolname = session_user`);
  if (!role?.expected_login) throw new PermissionError("Expected a direct login as omnidesk_app");
  if (!role.restricted || !role.standalone || !role.database_restricted) {
    throw new PermissionError("Unexpected attributes, role memberships or database CREATE privilege for omnidesk_app");
  }

  const { rows: schemas } = await client.query(`SELECT nspname,
      has_schema_privilege(oid, 'USAGE') AND
      NOT has_schema_privilege(oid, 'CREATE, USAGE WITH GRANT OPTION') AS restricted
    FROM pg_namespace WHERE nspname IN ('app', 'public')`);
  if (schemas.length !== 2 || schemas.some((schema) => !schema.restricted)) {
    throw new PermissionError("Expected USAGE without CREATE or grant option on app and public schemas");
  }

  const { rows: tables } = await client.query(`
    WITH permissions AS (
      SELECT c.oid AS relation_oid, n.nspname || '.' || c.relname AS table_name, right_name, position,
        has_table_privilege(c.oid, right_name) AS full_table,
        CASE WHEN right_name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
          THEN has_any_column_privilege(c.oid, right_name)
          ELSE false
        END AS any_column,
        CASE WHEN right_name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
          THEN has_any_column_privilege(c.oid, right_name || ' WITH GRANT OPTION')
          ELSE has_table_privilege(c.oid, right_name || ' WITH GRANT OPTION')
        END AS can_grant
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
        'REFERENCES', 'TRIGGER', 'MAINTAIN']::text[]) WITH ORDINALITY AS rights(right_name, position)
      WHERE n.nspname IN ('app', 'public') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    ), column_permissions AS (
      SELECT p.table_name,
        array_agg(p.right_name || ':' || a.attname
          ORDER BY p.right_name COLLATE "C", a.attname COLLATE "C") AS grants
      FROM permissions p
      JOIN pg_attribute a ON a.attrelid = p.relation_oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE CASE WHEN p.any_column AND NOT p.full_table
        THEN has_column_privilege(p.relation_oid, a.attnum, p.right_name)
        ELSE false
      END
      GROUP BY p.table_name
    )
    SELECT table_name,
      COALESCE(string_agg(right_name, ',' ORDER BY position) FILTER (WHERE full_table), '') AS privileges,
      COALESCE(column_permissions.grants, ARRAY[]::text[]) AS column_grants,
      bool_or(can_grant) AS grant_option
    FROM permissions
    LEFT JOIN column_permissions USING (table_name)
    GROUP BY table_name, column_permissions.grants
    ORDER BY table_name`);
  const missingTables = new Set(expectedTablePrivileges.keys());
  for (const table of tables) {
    const { table_name: name, privileges } = table;
    if (!missingTables.delete(name)) throw new PermissionError(`Unexpected relation ${name}`);
    const expected = expectedTablePrivileges.get(name);
    if (privileges !== expected) {
      throw new PermissionError(`Unexpected table grants for ${name} (expected ${expected || "none"}, found ${privileges || "none"})`);
    }
    const expectedColumns = expectedColumnPrivileges.get(name) ?? [];
    if (table.column_grants.length !== expectedColumns.length ||
      table.column_grants.some((grant, index) => grant !== expectedColumns[index])) {
      throw new PermissionError(`Unexpected column grants for ${name} (expected ${expectedColumns.join(", ") || "none"}, found ${table.column_grants.join(", ") || "none"})`);
    }
    if (table.grant_option) throw new PermissionError(`Unexpected grant option for ${name}`);
  }
  if (missingTables.size > 0) {
    throw new PermissionError(`Missing expected relations: ${[...missingTables].join(", ")}`);
  }
  await client.query("COMMIT");
}

let client;
try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--dedicated")) {
    throw new PermissionError("Usage: npm run db:verify-runtime -- [--dedicated]");
  }
  const target = dedicatedDatabaseConfig(args[0] === "--dedicated");
  if (!process.env.DATABASE_URL) throw new PermissionError("DATABASE_URL is required");
  client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  await client.connect();
  await verifyRuntime(client);
  if (target) await verifyDedicatedDatabase(client, target);
  console.log("PostgreSQL runtime permissions verified");
  if (target) console.log("Dedicated PostgreSQL target verified");
} catch (error) {
  const message = error instanceof PermissionError || error instanceof DedicatedDatabaseError
    ? error.message
    : "Could not verify PostgreSQL runtime permissions. Check the connection and PostgreSQL version.";
  console.error(message);
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => undefined);
}
