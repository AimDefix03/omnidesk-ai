-- Apply to the dedicated pilot database after migrations and before onboarding.
-- PostgreSQL rejects installation if the database already has multiple organizations.
CREATE UNIQUE INDEX pilot_single_organization ON app.organizations ((true));
