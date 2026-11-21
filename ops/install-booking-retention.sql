-- Run once per database as its administrator. See docs/RETENTION_OPERATIONS.md.
BEGIN;
CREATE SCHEMA retention;
REVOKE ALL ON SCHEMA retention FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA retention TO omnidesk_retention_owner;
GRANT USAGE ON SCHEMA retention TO omnidesk_retention_execute;

CREATE TABLE retention.authorized_login (
  role_oid oid NOT NULL,
  role_name name NOT NULL,
  organization_id uuid NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  PRIMARY KEY (role_oid, organization_id)
);
REVOKE ALL ON retention.authorized_login FROM PUBLIC;
GRANT SELECT ON retention.authorized_login TO omnidesk_retention_owner;

GRANT USAGE ON SCHEMA app TO omnidesk_retention_owner;
GRANT SELECT (id, time_zone) ON app.organizations TO omnidesk_retention_owner;
GRANT SELECT (id, organization_id, starts_at, ends_at, status, cancelled_at), UPDATE (id), DELETE
  ON app.appointments TO omnidesk_retention_owner;
GRANT SELECT (id, organization_id, appointment_id, status), UPDATE (id), DELETE
  ON app.outbox_events TO omnidesk_retention_owner;
GRANT SELECT (organization_id, appointment_id), DELETE
  ON app.booking_idempotency TO omnidesk_retention_owner;
GRANT SELECT, INSERT, UPDATE (booking_count), DELETE
  ON app.booking_monthly_pending, app.booking_monthly_history TO omnidesk_retention_owner;

CREATE FUNCTION retention.apply_booking_retention(p_org uuid, p_expected_ready integer)
RETURNS TABLE (removed_count integer, blocked_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC'
SET lock_timeout = '5s'
AS $function$
DECLARE
  zone text;
  candidates uuid[];
  ready uuid[];
  months date[];
  cutoff timestamptz := CURRENT_TIMESTAMP - INTERVAL '90 days';
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM retention.authorized_login a
    JOIN pg_roles r ON r.oid = a.role_oid AND r.rolname = a.role_name
    WHERE r.rolname = SESSION_USER AND a.organization_id = p_org
  ) THEN
    RAISE EXCEPTION 'Retention tenant not authorized' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('booking-retention:' || p_org::text, 0));
  SELECT o.time_zone INTO STRICT zone FROM app.organizations o WHERE o.id = p_org;

  SELECT ARRAY(
    SELECT a.id FROM app.appointments a
    WHERE a.organization_id = p_org AND a.starts_at < CURRENT_TIMESTAMP
      AND ((a.status = 'confirmed' AND a.ends_at < cutoff)
        OR (a.status = 'cancelled' AND a.cancelled_at < cutoff))
    ORDER BY a.id FOR UPDATE
  ) INTO candidates;
  PERFORM e.id FROM app.outbox_events e
    WHERE e.organization_id = p_org AND e.appointment_id = ANY(candidates)
    ORDER BY e.id FOR UPDATE;
  SELECT ARRAY(
    SELECT a.id FROM app.appointments a
    WHERE a.organization_id = p_org AND a.id = ANY(candidates)
      AND NOT EXISTS (SELECT 1 FROM app.outbox_events e
        WHERE e.organization_id = p_org AND e.appointment_id = a.id
          AND e.status IN ('pending', 'processing'))
  ) INTO ready;
  IF p_expected_ready IS DISTINCT FROM cardinality(ready) THEN
    RAISE EXCEPTION 'Retention count differs from the reviewed preview' USING ERRCODE = '22023';
  END IF;

  DELETE FROM app.outbox_events WHERE organization_id = p_org AND appointment_id = ANY(ready);
  DELETE FROM app.booking_idempotency WHERE organization_id = p_org AND appointment_id = ANY(ready);
  WITH removed AS (
    DELETE FROM app.appointments WHERE organization_id = p_org AND id = ANY(ready)
    RETURNING starts_at, status
  ) INSERT INTO app.booking_monthly_pending (organization_id, month, status, booking_count)
    SELECT p_org, date_trunc('month', starts_at AT TIME ZONE zone)::date, status, count(*)::integer
    FROM removed GROUP BY 2, 3
    ON CONFLICT (organization_id, month, status) DO UPDATE
      SET booking_count = app.booking_monthly_pending.booking_count + EXCLUDED.booking_count;

  -- A month stays private until every source row in that local month is gone.
  SELECT ARRAY(
    SELECT DISTINCT p.month FROM app.booking_monthly_pending p
    WHERE p.organization_id = p_org
      AND ((p.month + INTERVAL '1 month') AT TIME ZONE zone) <= cutoff
      AND NOT EXISTS (SELECT 1 FROM app.appointments a
        WHERE a.organization_id = p_org
          AND date_trunc('month', a.starts_at AT TIME ZONE zone)::date = p.month)
  ) INTO months;
  INSERT INTO app.booking_monthly_history (organization_id, month, status, booking_count)
    SELECT organization_id, month, status, booking_count FROM app.booking_monthly_pending
    WHERE organization_id = p_org AND month = ANY(months) AND booking_count >= 5
      AND ((month + INTERVAL '13 months') AT TIME ZONE zone) > CURRENT_TIMESTAMP
    ON CONFLICT (organization_id, month, status) DO UPDATE
      SET booking_count = app.booking_monthly_history.booking_count + EXCLUDED.booking_count;
  DELETE FROM app.booking_monthly_pending WHERE organization_id = p_org
    AND (month = ANY(months) OR ((month + INTERVAL '13 months') AT TIME ZONE zone) <= CURRENT_TIMESTAMP);
  DELETE FROM app.booking_monthly_history WHERE organization_id = p_org
    AND ((month + INTERVAL '13 months') AT TIME ZONE zone) <= CURRENT_TIMESTAMP;

  RETURN QUERY SELECT cardinality(ready), cardinality(candidates) - cardinality(ready);
END;
$function$;

ALTER FUNCTION retention.apply_booking_retention(uuid, integer) OWNER TO omnidesk_retention_owner;
REVOKE CREATE ON SCHEMA retention FROM omnidesk_retention_owner;
REVOKE ALL ON FUNCTION retention.apply_booking_retention(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention.apply_booking_retention(uuid, integer) TO omnidesk_retention_execute;
COMMIT;
