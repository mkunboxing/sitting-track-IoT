import { Pool, types, type QueryResult, type QueryResultRow } from 'pg';

// Parse PostgreSQL int8 (bigint, OID 20) as JS number so duration/posture
// second columns match the existing SittingSession TypeScript types.
types.setTypeParser(20, (val: string) => parseInt(val, 10));

// Parse timestamptz (OID 1184) and timestamp (OID 1114) as ISO-8601 strings
// rather than Date objects, matching JSON/REST expectations across the app.
types.setTypeParser(1184, (val: string) => new Date(val).toISOString());
types.setTypeParser(1114, (val: string) => new Date(`${val}Z`).toISOString());

let pool: Pool | null = null;

/** Return the trimmed DATABASE_URL without surrounding quotes, if set. */
export function getDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) return undefined;
  const cleaned = raw.replace(/^['"](.*)['"]$/, '$1').trim();
  return cleaned || undefined;
}

export function isDatabaseConfigured(): boolean {
  const url = getDatabaseUrl();
  return !!url && (url.startsWith('postgres://') || url.startsWith('postgresql://'));
}

/** Lazy-initialized singleton connection pool for Neon / PostgreSQL. */
export function getPool(): Pool {
  if (pool) return pool;

  const connectionString = getDatabaseUrl();
  if (!connectionString) {
    throw new Error('Missing database credentials. Set DATABASE_URL in backend/.env.');
  }

  const requiresSsl =
    connectionString.includes('sslmode=require') ||
    connectionString.includes('.neon.tech');

  pool = new Pool({
    connectionString,
    ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on('error', (err) => {
    console.error('[DB] Unexpected idle client error:', err.message);
  });

  return pool;
}

/** Execute a parameterized SQL query against the pool. */
export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params);
}

/** Execute a parameterized SQL query and return the first row, or null. */
export async function queryOne<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<T | null> {
  const result = await getPool().query<T>(text, params);
  return result.rows[0] ?? null;
}

