// npm run db:migrate — creates or updates the database tables.
import "dotenv/config";
import { createPool } from "./db/pool";
import { migrate } from "./db/migrate";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const pool = createPool(url, process.env.DATABASE_SSL === "true");
  try {
    await migrate(pool);
    console.log("Database schema is up to date");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
