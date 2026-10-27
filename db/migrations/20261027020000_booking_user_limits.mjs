export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.booking_user_limits (
      user_id uuid PRIMARY KEY REFERENCES public."user" (id) ON DELETE CASCADE,
      window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      mutation_count integer NOT NULL DEFAULT 0 CHECK (mutation_count >= 0)
    );
    CREATE INDEX booking_user_limits_window_idx ON app.booking_user_limits (window_started_at);
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.booking_user_limits TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.booking_user_limits FROM omnidesk_app;
    DROP TABLE app.booking_user_limits;
  `);
};
