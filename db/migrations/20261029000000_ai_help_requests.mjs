export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.ai_request_audit
      ADD CONSTRAINT ai_request_audit_actor_unique UNIQUE (id, organization_id, user_id);

    CREATE TABLE app.ai_help_requests (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      organization_id uuid NOT NULL,
      requester_user_id uuid NOT NULL,
      ai_request_id uuid NOT NULL,
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      resolved_at timestamptz,
      resolved_by_user_id uuid,
      UNIQUE (organization_id, requester_user_id, ai_request_id),
      FOREIGN KEY (ai_request_id, organization_id, requester_user_id)
        REFERENCES app.ai_request_audit (id, organization_id, user_id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, requester_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, resolved_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      CHECK ((status = 'open' AND resolved_at IS NULL AND resolved_by_user_id IS NULL) OR
        (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_by_user_id IS NOT NULL))
    );
    CREATE INDEX ai_help_requests_org_status_created_idx
      ON app.ai_help_requests (organization_id, status, created_at DESC);
    GRANT SELECT, INSERT, UPDATE ON app.ai_help_requests TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.ai_help_requests FROM omnidesk_app;
    DROP TABLE app.ai_help_requests;
    ALTER TABLE app.ai_request_audit DROP CONSTRAINT ai_request_audit_actor_unique;
  `);
};
