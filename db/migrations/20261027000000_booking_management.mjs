export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.appointments ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
    ALTER TABLE app.appointments ADD COLUMN updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE app.appointments ADD COLUMN cancelled_by_user_id uuid;
    ALTER TABLE app.appointments ADD CONSTRAINT appointment_canceller_membership
      FOREIGN KEY (organization_id, cancelled_by_user_id)
      REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT;
    ALTER TABLE app.outbox_events DROP CONSTRAINT outbox_events_event_type_check;
    ALTER TABLE app.outbox_events ADD CONSTRAINT outbox_events_event_type_check
      CHECK (event_type IN ('appointment.created', 'appointment.rescheduled', 'appointment.cancelled'));
    ALTER TABLE app.outbox_events ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE app.outbox_events ADD COLUMN appointment_version integer NOT NULL DEFAULT 1 CHECK (appointment_version > 0);
    ALTER TABLE app.outbox_events ADD COLUMN locked_at timestamptz;
    ALTER TABLE app.outbox_events ADD COLUMN external_id text;
    ALTER TABLE app.outbox_events ADD COLUMN last_error_code text;
    ALTER TABLE app.outbox_events DROP CONSTRAINT outbox_events_status_check;
    ALTER TABLE app.outbox_events ADD CONSTRAINT outbox_events_status_check
      CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'skipped'));
    CREATE INDEX outbox_events_due_idx ON app.outbox_events (next_attempt_at, created_at, id)
      WHERE status IN ('pending', 'processing');

    CREATE TABLE app.public_booking_links (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
      created_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
      booking_count integer NOT NULL DEFAULT 0 CHECK (booking_count >= 0),
      window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (expires_at > created_at),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX public_booking_links_org_idx ON app.public_booking_links (organization_id, created_at DESC);
    ALTER TABLE app.appointments ADD COLUMN public_booking_link_id uuid;
    ALTER TABLE app.appointments ADD CONSTRAINT appointment_public_link_fk
      FOREIGN KEY (organization_id, public_booking_link_id)
      REFERENCES app.public_booking_links (organization_id, id) ON DELETE RESTRICT;
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.public_booking_links TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.public_booking_links FROM omnidesk_app;
    ALTER TABLE app.appointments DROP CONSTRAINT appointment_public_link_fk;
    ALTER TABLE app.appointments DROP COLUMN public_booking_link_id;
    DROP TABLE app.public_booking_links;
    DROP INDEX app.outbox_events_due_idx;
    ALTER TABLE app.outbox_events DROP COLUMN last_error_code;
    ALTER TABLE app.outbox_events DROP COLUMN external_id;
    ALTER TABLE app.outbox_events DROP COLUMN locked_at;
    ALTER TABLE app.outbox_events DROP COLUMN next_attempt_at;
    ALTER TABLE app.outbox_events DROP COLUMN appointment_version;
    ALTER TABLE app.outbox_events DROP CONSTRAINT outbox_events_status_check;
    ALTER TABLE app.outbox_events ADD CONSTRAINT outbox_events_status_check
      CHECK (status IN ('pending', 'processing', 'succeeded', 'failed'));
    ALTER TABLE app.outbox_events DROP CONSTRAINT outbox_events_event_type_check;
    ALTER TABLE app.outbox_events ADD CONSTRAINT outbox_events_event_type_check
      CHECK (event_type IN ('appointment.created', 'appointment.cancelled'));
    ALTER TABLE app.appointments DROP CONSTRAINT appointment_canceller_membership;
    ALTER TABLE app.appointments DROP COLUMN cancelled_by_user_id;
    ALTER TABLE app.appointments DROP COLUMN updated_at;
    ALTER TABLE app.appointments DROP COLUMN version;
  `);
};
