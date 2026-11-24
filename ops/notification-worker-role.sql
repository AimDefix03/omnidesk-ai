-- Apply once with the deployment administrator after migrations.
-- Grant this role only to the notification worker login.
BEGIN;
CREATE ROLE omnidesk_notifications NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA app TO omnidesk_notifications;
GRANT SELECT (id, organization_id, appointment_id, event_type, appointment_version,
    status, next_attempt_at, locked_at, attempt_count, created_at),
  UPDATE (status, locked_at, last_error_code, processed_at, attempt_count, external_id, next_attempt_at)
  ON app.outbox_events TO omnidesk_notifications;
GRANT SELECT (id, organization_id, service_id, customer_contact, starts_at, status, version)
  ON app.appointments TO omnidesk_notifications;
GRANT SELECT (id, name, time_zone) ON app.organizations TO omnidesk_notifications;
GRANT SELECT (id, organization_id, name) ON app.services TO omnidesk_notifications;
COMMIT;
