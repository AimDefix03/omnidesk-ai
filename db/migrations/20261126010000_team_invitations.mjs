export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.team_invitations (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE RESTRICT,
      token_hash text NOT NULL UNIQUE CHECK (token_hash COLLATE "C" ~ '^[a-f0-9]{64}$'),
      recipient_email text NOT NULL CHECK (char_length(recipient_email) BETWEEN 3 AND 254 AND recipient_email = lower(recipient_email)),
      role text NOT NULL CHECK (role IN ('admin', 'member')),
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      accepted_at timestamptz,
      accepted_by_user_id uuid,
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      CHECK ((accepted_at IS NULL) = (accepted_by_user_id IS NULL)),
      CHECK (revoked_at IS NULL OR accepted_at IS NULL)
    );
    CREATE UNIQUE INDEX team_invitations_one_pending_recipient
      ON app.team_invitations (organization_id, recipient_email)
      WHERE accepted_at IS NULL AND revoked_at IS NULL;
    CREATE INDEX team_invitations_organization_created ON app.team_invitations (organization_id, created_at DESC, id DESC);

    GRANT SELECT ON app.team_invitations TO omnidesk_app;
    GRANT INSERT (organization_id, token_hash, recipient_email, role, created_by_user_id, expires_at)
      ON app.team_invitations TO omnidesk_app;
    GRANT UPDATE (revoked_at, accepted_at, accepted_by_user_id) ON app.team_invitations TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql("DROP TABLE app.team_invitations");
};
