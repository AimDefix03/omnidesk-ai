export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.staff_closures (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      staff_id uuid NOT NULL,
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL,
      reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 160),
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (ends_at > starts_at),
      FOREIGN KEY (organization_id, staff_id) REFERENCES app.staff (organization_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, created_by_user_id) REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX staff_closures_org_staff_time_idx ON app.staff_closures (organization_id, staff_id, starts_at, ends_at);

    CREATE TABLE app.appointments (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      service_id uuid NOT NULL,
      staff_id uuid NOT NULL,
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL,
      customer_name text NOT NULL CHECK (length(customer_name) BETWEEN 1 AND 120),
      customer_contact text NOT NULL CHECK (length(customer_contact) BETWEEN 3 AND 200),
      status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      cancelled_at timestamptz,
      CHECK (ends_at > starts_at),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, service_id) REFERENCES app.services (organization_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, staff_id) REFERENCES app.staff (organization_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, staff_id, service_id)
        REFERENCES app.staff_services (organization_id, staff_id, service_id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      EXCLUDE USING gist (
        organization_id WITH =, staff_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
      ) WHERE (status = 'confirmed')
    );
    CREATE INDEX appointments_org_starts_idx ON app.appointments (organization_id, starts_at DESC, id);
    CREATE INDEX appointments_org_staff_time_idx ON app.appointments (organization_id, staff_id, starts_at, ends_at) WHERE status = 'confirmed';

    CREATE TABLE app.booking_idempotency (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      actor_user_id uuid NOT NULL,
      idempotency_key uuid NOT NULL,
      payload_hash text NOT NULL CHECK (length(payload_hash) = 64),
      appointment_id uuid,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, actor_user_id, idempotency_key),
      FOREIGN KEY (organization_id, actor_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, appointment_id)
        REFERENCES app.appointments (organization_id, id) ON DELETE RESTRICT
    );

    CREATE TABLE app.outbox_events (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      appointment_id uuid NOT NULL,
      event_type text NOT NULL CHECK (event_type IN ('appointment.created', 'appointment.cancelled')),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      processed_at timestamptz,
      FOREIGN KEY (organization_id, appointment_id)
        REFERENCES app.appointments (organization_id, id) ON DELETE RESTRICT
    );
    CREATE INDEX outbox_events_status_created_idx ON app.outbox_events (status, created_at, id);
    CREATE INDEX outbox_events_org_created_idx ON app.outbox_events (organization_id, created_at DESC);

    GRANT SELECT, INSERT, UPDATE, DELETE ON app.staff_closures, app.appointments, app.booking_idempotency, app.outbox_events TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.outbox_events, app.booking_idempotency, app.appointments, app.staff_closures FROM omnidesk_app;
    DROP TABLE app.outbox_events;
    DROP TABLE app.booking_idempotency;
    DROP TABLE app.appointments;
    DROP TABLE app.staff_closures;
  `);
};
