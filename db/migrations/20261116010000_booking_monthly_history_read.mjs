export const up = (pgm) => {
  pgm.sql("GRANT SELECT ON app.booking_monthly_history TO omnidesk_app");
};

export const down = (pgm) => {
  pgm.sql("REVOKE SELECT ON app.booking_monthly_history FROM omnidesk_app");
};
