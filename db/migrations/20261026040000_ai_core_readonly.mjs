export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.knowledge_documents (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      body text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
      status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
      revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
      created_by_user_id uuid NOT NULL,
      updated_by_user_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      published_at timestamptz,
      FOREIGN KEY (organization_id, created_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (organization_id, updated_by_user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX knowledge_documents_org_status_idx
      ON app.knowledge_documents (organization_id, status, updated_at DESC);

    CREATE TABLE app.ai_daily_usage (
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      usage_day date NOT NULL,
      request_count integer NOT NULL CHECK (request_count BETWEEN 0 AND 25),
      PRIMARY KEY (organization_id, usage_day)
    );

    CREATE TABLE app.ai_request_audit (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
      user_id uuid NOT NULL,
      model text NOT NULL,
      status text NOT NULL CHECK (status IN ('started', 'succeeded', 'failed')),
      source_count integer NOT NULL DEFAULT 0,
      tool_calls integer NOT NULL DEFAULT 0,
      input_tokens integer,
      output_tokens integer,
      error_code text,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at timestamptz,
      FOREIGN KEY (organization_id, user_id)
        REFERENCES app.memberships (organization_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX ai_request_audit_org_created_idx
      ON app.ai_request_audit (organization_id, created_at DESC);

    GRANT SELECT, INSERT, UPDATE, DELETE ON app.knowledge_documents TO omnidesk_app;
    GRANT SELECT, INSERT, UPDATE ON app.ai_daily_usage, app.ai_request_audit TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    REVOKE ALL ON app.knowledge_documents, app.ai_daily_usage, app.ai_request_audit FROM omnidesk_app;
    DROP TABLE app.ai_request_audit;
    DROP TABLE app.ai_daily_usage;
    DROP TABLE app.knowledge_documents;
  `);
};
