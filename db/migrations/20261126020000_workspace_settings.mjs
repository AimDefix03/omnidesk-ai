export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.organizations
      ADD COLUMN settings_version integer NOT NULL DEFAULT 1 CHECK (settings_version > 0);
    GRANT UPDATE (name, time_zone, settings_version) ON app.organizations TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE UPDATE (name, time_zone, settings_version) ON app.organizations FROM omnidesk_app;
    ALTER TABLE app.organizations DROP COLUMN settings_version;
  `);
};
