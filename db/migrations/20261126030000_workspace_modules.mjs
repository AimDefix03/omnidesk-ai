export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.organizations ADD COLUMN enabled_modules text[] NOT NULL
      DEFAULT ARRAY['booking', 'inventory', 'knowledge', 'assistant']::text[]
      CHECK (enabled_modules <@ ARRAY['booking', 'inventory', 'knowledge', 'assistant']::text[]
        AND cardinality(enabled_modules) <= 4 AND array_position(enabled_modules, NULL) IS NULL);
    GRANT UPDATE (enabled_modules) ON app.organizations TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql("ALTER TABLE app.organizations DROP COLUMN enabled_modules");
};
