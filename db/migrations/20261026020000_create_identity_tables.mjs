export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.organizations (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 100),
      created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
    CREATE TABLE app.memberships (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
      role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
      created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      PRIMARY KEY (organization_id, user_id)
    );
    CREATE UNIQUE INDEX memberships_one_owner_per_org
      ON app.memberships (organization_id) WHERE role = 'owner';
    CREATE INDEX memberships_user_org_idx
      ON app.memberships (user_id, organization_id);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE app.memberships;
    DROP TABLE app.organizations;
  `);
};
