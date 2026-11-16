import pg from "pg";
import { previewMaintenance } from "./lib/maintenance-preview.mjs";

if (process.argv.length !== 2 || !process.env.RETENTION_DATABASE_URL || !process.env.RETENTION_ORGANIZATION_ID) {
  console.error("Preview requires RETENTION_DATABASE_URL and RETENTION_ORGANIZATION_ID; no arguments are accepted");
  process.exit(78);
}
const client = new pg.Client({ connectionString: process.env.RETENTION_DATABASE_URL });
try {
  await client.connect();
  console.log(JSON.stringify(await previewMaintenance(client, process.env.RETENTION_ORGANIZATION_ID)));
} catch {
  console.error("Maintenance preview failed; check restricted credentials, organization and database availability");
  process.exitCode = 78;
} finally {
  await client.end().catch(() => undefined);
}
