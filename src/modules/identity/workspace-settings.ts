import { requireRole, type ActorContext } from "./actor";
import { getPool } from "./db";
import { ApiError } from "./http";
import { workspaceModuleKeys, type WorkspaceModule } from "./workspace-modules";

type SettingsRow = { name: string; time_zone: string; settings_version: number; enabled_modules: WorkspaceModule[] };
export type WorkspaceSettings = { name: string; timeZone: string; version: number; timeZoneLocked: boolean; enabledModules: WorkspaceModule[] };

// Existing staff or services are prerequisites for every time-sensitive booking write.
const bookingZoneLocked = `EXISTS (SELECT 1 FROM app.staff WHERE organization_id = $1)
  OR EXISTS (SELECT 1 FROM app.services WHERE organization_id = $1)
  OR EXISTS (SELECT 1 FROM app.booking_monthly_history WHERE organization_id = $1)`;

function mapSettings(row: SettingsRow, timeZoneLocked: boolean): WorkspaceSettings {
  return { name: row.name, timeZone: row.time_zone, version: row.settings_version, timeZoneLocked, enabledModules: row.enabled_modules };
}

function forbidden(): ApiError {
  return new ApiError(403, "forbidden", "Insufficient permissions");
}

export function parseWorkspaceSettings(input: Record<string, unknown>) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const timeZone = typeof input.timeZone === "string" ? input.timeZone.trim() : "";
  const { expectedVersion } = input;
  if (!name || name.length > 120 ||
    !timeZone || timeZone.length > 100 ||
    typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2_147_483_647) {
    throw new ApiError(422, "invalid_workspace_settings", "Invalid name, time zone or settings version");
  }
  let enabledModules: WorkspaceModule[] | undefined;
  if (input.enabledModules !== undefined) {
    if (!Array.isArray(input.enabledModules)) throw new ApiError(422, "invalid_workspace_modules", "Invalid workspace modules");
    const requested = input.enabledModules;
    enabledModules = workspaceModuleKeys.filter((key) => requested.includes(key));
    if (requested.length !== enabledModules.length) throw new ApiError(422, "invalid_workspace_modules", "Invalid workspace modules");
  }
  return { name, timeZone, expectedVersion, enabledModules };
}

export async function readWorkspaceSettings(actor: ActorContext): Promise<WorkspaceSettings> {
  requireRole(actor, ["owner", "admin"]);
  const { rows: [current] } = await getPool().query<SettingsRow & { locked: boolean }>(
    `SELECT o.name, o.time_zone, o.settings_version, o.enabled_modules, (${bookingZoneLocked}) AS locked
      FROM app.organizations o
      JOIN app.memberships m ON m.organization_id = o.id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
      WHERE o.id = $1`, [actor.organizationId, actor.userId],
  );
  if (!current) throw forbidden();
  return mapSettings(current, current.locked);
}

export async function updateWorkspaceSettings(actor: ActorContext, input: ReturnType<typeof parseWorkspaceSettings>): Promise<WorkspaceSettings> {
  requireRole(actor, ["owner"]);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const { rows: [current] } = await client.query<SettingsRow>(
      `SELECT o.name, o.time_zone, o.settings_version, o.enabled_modules
        FROM app.organizations o
        JOIN app.memberships m ON m.organization_id = o.id AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role = 'owner'
        WHERE o.id = $1 FOR UPDATE OF o FOR SHARE OF m`, [actor.organizationId, actor.userId],
    );
    if (!current) throw forbidden();
    const nameChanged = input.name !== current.name;
    if (nameChanged && /[\u0000-\u001f\u007f]/u.test(input.name)) {
      throw new ApiError(422, "invalid_workspace_settings", "Invalid organization name");
    }

    let timeZone = input.timeZone;
    if (timeZone !== current.time_zone) {
      const invalidZone = () => new ApiError(422, "invalid_workspace_time_zone", "Provide a valid IANA time zone");
      const { rows: [known] } = await client.query<{ name: string }>(
        "SELECT name FROM pg_catalog.pg_timezone_names WHERE lower(name) = lower($1) ORDER BY name LIMIT 1", [timeZone],
      );
      if (!known) throw invalidZone();
      try {
        new Intl.DateTimeFormat("en", { timeZone: known.name });
      } catch {
        throw invalidZone();
      }
      timeZone = known.name;
    }

    const zoneChanged = timeZone !== current.time_zone;
    const enabledModules = input.enabledModules ?? current.enabled_modules;
    const modulesChanged = enabledModules.length !== current.enabled_modules.length ||
      enabledModules.some((key) => !current.enabled_modules.includes(key));
    const changed = zoneChanged || nameChanged || modulesChanged;
    if (changed && input.expectedVersion !== current.settings_version) {
      throw new ApiError(409, "workspace_settings_conflict", "Workspace settings have changed");
    }
    // Catalog inserts take a foreign-key lock on the organization. Read booking
    // state after acquiring FOR UPDATE so concurrent setup has a defined order.
    const { rows: [{ locked }] } = await client.query<{ locked: boolean }>(
      `SELECT (${bookingZoneLocked}) AS locked`, [actor.organizationId],
    );
    if (zoneChanged && locked) {
      throw new ApiError(409, "workspace_time_zone_locked", "The time zone is locked by booking setup");
    }
    let settings = current;
    if (changed) {
      const { rows } = await client.query<SettingsRow>(
        `UPDATE app.organizations SET name = $2, time_zone = $3, settings_version = settings_version + 1, enabled_modules = $4
          WHERE id = $1 RETURNING name, time_zone, settings_version, enabled_modules`, [actor.organizationId, input.name, timeZone, enabledModules],
      );
      settings = rows[0];
    }
    await client.query("COMMIT");
    return mapSettings(settings, locked);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
