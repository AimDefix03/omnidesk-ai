export function up(pgm) {
  pgm.sql(`
    REVOKE UPDATE ON app.appointments, app.booking_idempotency FROM omnidesk_app;
    GRANT UPDATE (starts_at, ends_at, status, version, cancelled_at, cancelled_by_user_id, updated_at)
      ON app.appointments TO omnidesk_app;
    GRANT UPDATE (appointment_id) ON app.booking_idempotency TO omnidesk_app;
  `);
}

export function down(pgm) {
  pgm.sql(`
    REVOKE UPDATE (starts_at, ends_at, status, version, cancelled_at, cancelled_by_user_id, updated_at)
      ON app.appointments FROM omnidesk_app;
    REVOKE UPDATE (appointment_id) ON app.booking_idempotency FROM omnidesk_app;
    GRANT UPDATE ON app.appointments, app.booking_idempotency TO omnidesk_app;
  `);
}
