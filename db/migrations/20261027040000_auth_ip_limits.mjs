export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.auth_ip_limits (
      ip_hash text NOT NULL CHECK (length(ip_hash) = 64),
      action text NOT NULL CHECK (action IN ('sign-up', 'sign-in')),
      window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      PRIMARY KEY (ip_hash, action)
    );
    CREATE INDEX auth_ip_limits_window_idx ON app.auth_ip_limits (window_started_at);
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.auth_ip_limits TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.auth_ip_limits FROM omnidesk_app;
    DROP TABLE app.auth_ip_limits;
  `);
};
