import { betterAuth } from "better-auth";

import { getPool } from "./db";

function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  const baseURL = process.env.BETTER_AUTH_URL;
  if (!secret || secret.length < 32 || !baseURL) {
    throw new Error("BETTER_AUTH_SECRET (32+ chars) and BETTER_AUTH_URL are required");
  }
  return betterAuth({
    database: getPool(),
    secret,
    baseURL,
    emailAndPassword: { enabled: true },
    advanced: { database: { generateId: "uuid" } },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;

export function getAuth(): ReturnType<typeof createAuth> {
  return (instance ??= createAuth());
}
