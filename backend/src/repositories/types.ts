import type { QueryResult, QueryResultRow } from "pg";

/** Anything that can run a query: a Pool, or a single client. */
export interface Queryable {
  query<R extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}
