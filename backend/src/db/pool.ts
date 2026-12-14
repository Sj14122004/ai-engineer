import { Pool } from "pg";

export function createPool(connectionString: string, ssl = false): Pool {
  return new Pool({
    connectionString,
    max: 10,
    // Hosted Postgres (e.g. Supabase's pooler) presents a certificate signed by
    // the provider's own CA, so we encrypt without verifying the chain.
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
  });
}
