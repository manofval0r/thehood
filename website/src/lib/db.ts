import "server-only";
import postgres from "postgres";

/**
 * Direct PostgreSQL connection via `DATABASE_URL`.
 *
 * Works with Neon, Docker Postgres, Railway, or any standard PostgreSQL
 * server. Uses `prepare: false` for PgBouncer / serverless pooler
 * compatibility and formats date/timestamptz columns as ISO strings to match
 * the existing application types.
 */

export type Sql = ReturnType<typeof postgres>;

const globalForDb = globalThis as unknown as {
  __thehoodSql?: Sql;
};

export function databaseUrl(): string | null {
  const url = process.env.DATABASE_URL?.trim();
  return url || null;
}

export function isConfigured(): boolean {
  return databaseUrl() !== null;
}

export function getSql(): Sql {
  const url = databaseUrl();
  if (!url) {
    throw new Error(
      "The database is not configured: DATABASE_URL must be set."
    );
  }
  if (!globalForDb.__thehoodSql) {
    const isLocal = /localhost|127\.0\.0\.1/.test(url);
    globalForDb.__thehoodSql = postgres(url, {
      prepare: false,
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
      ssl: isLocal ? false : "require",
      types: {
        // date -> YYYY-MM-DD string
        date: {
          to: 1082,
          from: [1082],
          serialize: (x: string | Date) =>
            x instanceof Date ? x.toISOString().slice(0, 10) : String(x),
          parse: (x: string) => x,
        },
        // timestamp -> ISO string
        timestamp: {
          to: 1114,
          from: [1114],
          serialize: (x: string | Date) =>
            x instanceof Date ? x.toISOString() : String(x),
          parse: (x: string) => new Date(x.replace(" ", "T") + "Z").toISOString(),
        },
        // timestamptz -> ISO string
        timestamptz: {
          to: 1184,
          from: [1184],
          serialize: (x: string | Date) =>
            x instanceof Date ? x.toISOString() : String(x),
          parse: (x: string) => new Date(x).toISOString(),
        },
      },
    });
  }
  return globalForDb.__thehoodSql;
}
