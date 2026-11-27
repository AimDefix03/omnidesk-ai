export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.memberships
      ADD COLUMN revoked_at timestamptz,
      ADD COLUMN access_version integer NOT NULL DEFAULT 1 CHECK (access_version > 0),
      ADD CONSTRAINT memberships_owner_active CHECK (role <> 'owner' OR revoked_at IS NULL);
    ALTER TABLE app.team_invitations ALTER COLUMN created_at SET DEFAULT clock_timestamp();
    REVOKE UPDATE ON app.memberships FROM omnidesk_app;
    GRANT UPDATE (access_version, revoked_at, role) ON app.memberships TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    LOCK TABLE app.memberships IN ACCESS EXCLUSIVE MODE;
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM app.memberships WHERE revoked_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot remove membership revocation while revoked memberships exist';
      END IF;
    END
    $$;
    REVOKE UPDATE (access_version, revoked_at, role) ON app.memberships FROM omnidesk_app;
    GRANT UPDATE ON app.memberships TO omnidesk_app;
    ALTER TABLE app.memberships DROP CONSTRAINT memberships_owner_active,
      DROP COLUMN access_version, DROP COLUMN revoked_at;
    ALTER TABLE app.team_invitations ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
  `);
};
