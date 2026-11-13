export const up = (pgm) => {
  pgm.sql(`
    REVOKE UPDATE, DELETE ON app.services, app.staff_services FROM omnidesk_app;
    REVOKE DELETE ON app.staff FROM omnidesk_app;
    REVOKE UPDATE ON app.weekly_hours, app.staff_closures FROM omnidesk_app;
    REVOKE DELETE ON app.appointments, app.booking_idempotency, app.outbox_events FROM omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    GRANT UPDATE, DELETE ON app.services, app.staff_services TO omnidesk_app;
    GRANT DELETE ON app.staff TO omnidesk_app;
    GRANT UPDATE ON app.weekly_hours, app.staff_closures TO omnidesk_app;
    GRANT DELETE ON app.appointments, app.booking_idempotency, app.outbox_events TO omnidesk_app;
  `);
};
