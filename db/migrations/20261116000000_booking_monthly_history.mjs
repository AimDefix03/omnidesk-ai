export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.booking_monthly_pending (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
      status text NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
      booking_count integer NOT NULL CHECK (booking_count > 0),
      PRIMARY KEY (organization_id, month, status)
    );
    CREATE INDEX booking_monthly_pending_month_idx ON app.booking_monthly_pending (month);

    CREATE TABLE app.booking_monthly_history (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
      status text NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
      booking_count integer NOT NULL CHECK (booking_count >= 5),
      PRIMARY KEY (organization_id, month, status)
    );
    CREATE INDEX booking_monthly_history_month_idx ON app.booking_monthly_history (month);

    REVOKE ALL ON app.booking_monthly_pending, app.booking_monthly_history FROM PUBLIC, omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE app.booking_monthly_history;
    DROP TABLE app.booking_monthly_pending;
  `);
};
