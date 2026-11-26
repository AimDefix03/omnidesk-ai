export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE app.inventory_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE RESTRICT,
      name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
      UNIQUE (organization_id, id)
    );
    CREATE INDEX inventory_products_catalog ON app.inventory_products (organization_id, name, id);

    CREATE TABLE app.inventory_variants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      product_id uuid NOT NULL,
      name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
      sku text NOT NULL CHECK (sku COLLATE "C" ~ '^[A-Z0-9][A-Z0-9._-]{0,63}$'),
      quantity integer NOT NULL DEFAULT 0 CHECK (quantity BETWEEN 0 AND 1000000000),
      UNIQUE (organization_id, sku),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, product_id) REFERENCES app.inventory_products (organization_id, id) ON DELETE RESTRICT
    );
    CREATE INDEX inventory_variants_catalog ON app.inventory_variants (organization_id, product_id, sku, id);

    CREATE TABLE app.inventory_movements (
      organization_id uuid NOT NULL,
      variant_id uuid NOT NULL,
      operation_id uuid NOT NULL,
      actor_user_id uuid NOT NULL,
      delta integer NOT NULL CHECK (delta BETWEEN -1000000000 AND 1000000000 AND delta <> 0),
      quantity_after integer NOT NULL CHECK (quantity_after BETWEEN 0 AND 1000000000),
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, variant_id, operation_id),
      FOREIGN KEY (organization_id, variant_id) REFERENCES app.inventory_variants (organization_id, id) ON DELETE RESTRICT
    );

    GRANT SELECT ON app.inventory_products, app.inventory_variants, app.inventory_movements TO omnidesk_app;
    GRANT INSERT (organization_id, name), UPDATE (name) ON app.inventory_products TO omnidesk_app;
    GRANT INSERT (organization_id, product_id, name, sku), UPDATE (name, sku, quantity) ON app.inventory_variants TO omnidesk_app;
    GRANT INSERT (organization_id, variant_id, operation_id, actor_user_id, delta, quantity_after) ON app.inventory_movements TO omnidesk_app;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE app.inventory_movements;
    DROP TABLE app.inventory_variants;
    DROP TABLE app.inventory_products;
  `);
};
