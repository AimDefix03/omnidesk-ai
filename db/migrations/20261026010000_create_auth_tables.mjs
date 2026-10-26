// Schema generated from Better Auth 1.7.13 with PostgreSQL and UUID IDs.
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE public."user" (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      "emailVerified" boolean NOT NULL,
      image text,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
    CREATE TABLE public."session" (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      "expiresAt" timestamptz NOT NULL,
      token text NOT NULL UNIQUE,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz NOT NULL,
      "ipAddress" text,
      "userAgent" text,
      "userId" uuid NOT NULL REFERENCES public."user" (id) ON DELETE CASCADE
    );
    CREATE TABLE public."account" (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      "accountId" text NOT NULL,
      "providerId" text NOT NULL,
      "userId" uuid NOT NULL REFERENCES public."user" (id) ON DELETE CASCADE,
      "accessToken" text,
      "refreshToken" text,
      "idToken" text,
      "accessTokenExpiresAt" timestamptz,
      "refreshTokenExpiresAt" timestamptz,
      scope text,
      password text,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz NOT NULL
    );
    CREATE TABLE public."verification" (
      id uuid DEFAULT pg_catalog.gen_random_uuid() PRIMARY KEY,
      identifier text NOT NULL,
      value text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
    CREATE INDEX session_userid_idx ON public."session" ("userId");
    CREATE INDEX account_userid_idx ON public."account" ("userId");
    CREATE INDEX verification_identifier_idx ON public."verification" (identifier);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE public."verification";
    DROP TABLE public."account";
    DROP TABLE public."session";
    DROP TABLE public."user";
  `);
};
