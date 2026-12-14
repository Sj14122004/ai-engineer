import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

export function readSchema(): string {
  // schema.sql lives in src/db; this also works from dist/db after a build.
  const candidates = [
    path.join(__dirname, "schema.sql"),
    path.join(__dirname, "..", "..", "src", "db", "schema.sql"),
  ];
  for (const file of candidates) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      // try the next location
    }
  }
  throw new Error("schema.sql not found");
}

export async function migrate(pool: Pool): Promise<void> {
  await pool.query(readSchema());
}
