import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const direction = process.argv[2];
const databaseUrl = process.env.MIGRATION_DATABASE_URL;
if (!databaseUrl || (direction !== "up" && direction !== "down")) {
  throw new Error("MIGRATION_DATABASE_URL and migration direction up/down are required");
}

const cli = fileURLToPath(new URL("../node_modules/node-pg-migrate/bin/node-pg-migrate.js", import.meta.url));
const result = spawnSync(process.execPath, [cli, direction, "-m", "db/migrations", "--migrations-schema", "public"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: { ...process.env, DATABASE_URL: databaseUrl },
  stdio: "inherit",
});
if (result.error || result.status !== 0) {
  throw new Error(`migration ${direction} failed`);
}
