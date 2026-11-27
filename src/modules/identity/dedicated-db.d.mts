import type { ClientBase } from "pg";

type DedicatedDatabaseTarget = { systemId: string; databaseName: string };

export class DedicatedDatabaseError extends Error {}
export function dedicatedDatabaseConfig(required?: boolean): DedicatedDatabaseTarget | undefined;
export function verifyDedicatedDatabase(client: ClientBase, target: DedicatedDatabaseTarget): Promise<void>;
