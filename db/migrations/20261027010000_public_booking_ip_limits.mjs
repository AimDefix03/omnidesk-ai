export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.public_booking_ip_limits (
      ip_hash text PRIMARY KEY CHECK (length(ip_hash) = 64),
      window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
      booking_count integer NOT NULL DEFAULT 0 CHECK (booking_count >= 0)
    );
    CREATE INDEX public_booking_ip_limits_window_idx ON app.public_booking_ip_limits (window_started_at);
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.public_booking_ip_limits TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.public_booking_ip_limits FROM omnidesk_app;
    DROP TABLE app.public_booking_ip_limits;
  `);
};
