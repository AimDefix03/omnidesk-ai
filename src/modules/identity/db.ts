import { Pool } from "pg";

const globalWithPool = globalThis as typeof globalThis & { omnideskPool?: Pool };

export function getPool(): Pool {
  if (!globalWithPool.omnideskPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required");
    }
    globalWithPool.omnideskPool = new Pool({ connectionString });
  }
  return globalWithPool.omnideskPool;
}
