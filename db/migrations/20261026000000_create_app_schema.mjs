export const up = (pgm) => {
  pgm.sql("CREATE SCHEMA app;");
};

export const down = (pgm) => {
  pgm.sql("DROP SCHEMA app;");
};
