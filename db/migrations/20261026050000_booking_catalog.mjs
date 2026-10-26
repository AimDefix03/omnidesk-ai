export const up = (pgm) => {
  pgm.sql(`
    CREATE EXTENSION IF NOT EXISTS btree_gist;

    CREATE TABLE app.services (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 5 AND 480 AND duration_minutes % 5 = 0),
      price_cents integer NOT NULL CHECK (price_cents BETWEEN 0 AND 100000000),
      active boolean NOT NULL DEFAULT true,
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX services_org_active_idx ON app.services (organization_id, active, name);

    CREATE TABLE app.staff (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
      active boolean NOT NULL DEFAULT true,
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX staff_org_active_idx ON app.staff (organization_id, active, display_name);

    CREATE TABLE app.staff_services (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      staff_id uuid NOT NULL,
      service_id uuid NOT NULL,
      PRIMARY KEY (organization_id, staff_id, service_id),
      FOREIGN KEY (organization_id, staff_id) REFERENCES app.staff (organization_id, id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, service_id) REFERENCES app.services (organization_id, id) ON DELETE CASCADE
    );

    CREATE TABLE app.weekly_hours (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      staff_id uuid NOT NULL,
      weekday integer NOT NULL CHECK (weekday BETWEEN 0 AND 6),
      start_minute integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
      end_minute integer NOT NULL CHECK (end_minute BETWEEN 1 AND 1440 AND end_minute > start_minute),
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id, staff_id) REFERENCES app.staff (organization_id, id) ON DELETE CASCADE,
      EXCLUDE USING gist (
        organization_id WITH =, staff_id WITH =, weekday WITH =,
        int4range(start_minute, end_minute, '[)') WITH &&
      )
    );
    CREATE INDEX weekly_hours_org_staff_idx ON app.weekly_hours (organization_id, staff_id, weekday);

    GRANT SELECT, INSERT, UPDATE, DELETE ON app.services, app.staff, app.staff_services, app.weekly_hours TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.weekly_hours, app.staff_services, app.staff, app.services FROM omnidesk_app;
    DROP TABLE app.weekly_hours;
    DROP TABLE app.staff_services;
    DROP TABLE app.staff;
    DROP TABLE app.services;
  `);
};
