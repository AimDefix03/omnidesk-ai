export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.memberships ADD COLUMN added_by_user_id uuid;
    ALTER TABLE app.memberships ADD CONSTRAINT memberships_added_by_same_org_fk
      FOREIGN KEY (organization_id, added_by_user_id)
      REFERENCES app.memberships (organization_id, user_id)
      ON DELETE RESTRICT;

    REVOKE ALL ON SCHEMA app FROM PUBLIC;
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA app, public TO omnidesk_app;
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public."user", public."session", public."account", public."verification"
      TO omnidesk_app;
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON app.organizations, app.memberships
      TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.organizations, app.memberships FROM omnidesk_app;
    REVOKE ALL ON public."user", public."session", public."account", public."verification" FROM omnidesk_app;
    REVOKE USAGE ON SCHEMA app, public FROM omnidesk_app;
    GRANT USAGE ON SCHEMA public TO PUBLIC;
    ALTER TABLE app.memberships DROP CONSTRAINT memberships_added_by_same_org_fk;
    ALTER TABLE app.memberships DROP COLUMN added_by_user_id;
  `);
};
