import type { PoolClient, QueryResult, QueryResultRow } from "pg";

/** Anything that can run a query: a Pool, or a single client. */
export interface Queryable {
  query<R extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

/** A Pool: can also hand out one client for a transaction. */
export interface TxPool extends Queryable {
  connect(): Promise<PoolClient>;
}

/** Runs `fn` in a transaction; rolls back if it throws. */
export async function withTransaction<T>(pool: TxPool, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
