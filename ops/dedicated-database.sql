-- Apply as PostgreSQL administrator in the dedicated database after migrations
-- and pilot-single-organization.sql. The runtime can read the cluster identifier.
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO omnidesk_app;
