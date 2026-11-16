-- Apply once with the deployment administrator, in the application database.
-- A separate login must receive this role; do not grant it to omnidesk_app.
BEGIN;
CREATE ROLE omnidesk_retention_preview NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA app TO omnidesk_retention_preview;
GRANT SELECT (id) ON app.organizations TO omnidesk_retention_preview;
GRANT SELECT (id, organization_id, starts_at, ends_at, status, cancelled_at)
  ON app.appointments TO omnidesk_retention_preview;
GRANT SELECT (organization_id, appointment_id, status)
  ON app.outbox_events TO omnidesk_retention_preview;
COMMIT;
