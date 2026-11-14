export const up = (pgm) => {
  pgm.sql(`
    REVOKE UPDATE, DELETE ON app.organizations FROM omnidesk_app;
    REVOKE DELETE ON app.memberships, app.knowledge_documents FROM omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    GRANT UPDATE, DELETE ON app.organizations TO omnidesk_app;
    GRANT DELETE ON app.memberships, app.knowledge_documents TO omnidesk_app;
  `);
};
