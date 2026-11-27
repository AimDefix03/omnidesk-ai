import { Pool } from "pg";

import { dedicatedDatabaseConfig, verifyDedicatedDatabase } from "./dedicated-db.mjs";

const globalWithPool = globalThis as typeof globalThis & { omnideskPool?: Pool };

export function getPool(): Pool {
  if (!globalWithPool.omnideskPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required");
    }
    const dedicated = dedicatedDatabaseConfig();
    globalWithPool.omnideskPool = new Pool({
      connectionString,
      ...(dedicated && {
        connectionTimeoutMillis: 5000,
        onConnect: (client) => verifyDedicatedDatabase(client, dedicated),
      }),
    });
  }
  return globalWithPool.omnideskPool;
}
