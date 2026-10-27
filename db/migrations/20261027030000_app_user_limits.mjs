export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.app_user_limits (
      user_id uuid PRIMARY KEY REFERENCES public."user" (id) ON DELETE CASCADE,
      window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0)
    );
    CREATE INDEX app_user_limits_window_idx ON app.app_user_limits (window_started_at);
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.app_user_limits TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.app_user_limits FROM omnidesk_app;
    DROP TABLE app.app_user_limits;
  `);
};
