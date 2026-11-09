export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.ai_request_audit
      ADD COLUMN help_available boolean NOT NULL DEFAULT false;
    UPDATE app.ai_request_audit a SET help_available = true
     WHERE EXISTS (SELECT 1 FROM app.ai_help_requests h WHERE h.ai_request_id = a.id
       AND h.organization_id = a.organization_id AND h.requester_user_id = a.user_id);
  `);
};

export const down = (pgm) => {
  pgm.sql(`ALTER TABLE app.ai_request_audit DROP COLUMN help_available;`);
};
