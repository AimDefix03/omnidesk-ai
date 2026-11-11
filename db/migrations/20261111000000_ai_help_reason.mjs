export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.ai_request_audit ADD COLUMN help_reason text;
    UPDATE app.ai_request_audit SET help_reason = 'previous_request' WHERE help_available;
    ALTER TABLE app.ai_request_audit ADD CONSTRAINT ai_help_reason_matches_availability
      CHECK (help_available = (help_reason IS NOT NULL) AND
        (help_reason IS NULL OR help_reason IN
          ('missing_information', 'unknown_service', 'no_available_slots', 'empty_catalog', 'previous_request')));
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.ai_request_audit DROP CONSTRAINT ai_help_reason_matches_availability;
    ALTER TABLE app.ai_request_audit DROP COLUMN help_reason;
  `);
};
