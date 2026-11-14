export const up = (pgm) => {
  pgm.sql("REVOKE DELETE ON app.public_booking_links FROM omnidesk_app");
};

export const down = (pgm) => {
  pgm.sql("GRANT DELETE ON app.public_booking_links TO omnidesk_app");
};
