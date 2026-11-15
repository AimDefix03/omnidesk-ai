export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE app.appointments
      ADD COLUMN customer_anonymized_at timestamptz,
      ALTER COLUMN customer_name DROP NOT NULL,
      ALTER COLUMN customer_contact DROP NOT NULL,
      DROP CONSTRAINT appointments_customer_name_check,
      DROP CONSTRAINT appointments_customer_contact_check;
    ALTER TABLE app.appointments
      ADD CONSTRAINT appointments_customer_fields_check CHECK (
        (customer_name IS NOT NULL AND length(customer_name) BETWEEN 1 AND 120
          AND customer_contact IS NOT NULL AND length(customer_contact) BETWEEN 3 AND 200
          AND customer_anonymized_at IS NULL)
        OR (customer_name IS NULL AND customer_contact IS NULL AND customer_anonymized_at IS NOT NULL)
      );
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM app.appointments WHERE customer_anonymized_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot restore required customer fields after anonymization';
      END IF;
    END $$;
    ALTER TABLE app.appointments
      DROP CONSTRAINT appointments_customer_fields_check,
      DROP COLUMN customer_anonymized_at,
      ALTER COLUMN customer_name SET NOT NULL,
      ALTER COLUMN customer_contact SET NOT NULL,
      ADD CONSTRAINT appointments_customer_name_check CHECK (length(customer_name) BETWEEN 1 AND 120),
      ADD CONSTRAINT appointments_customer_contact_check CHECK (length(customer_contact) BETWEEN 3 AND 200);
  `);
};
