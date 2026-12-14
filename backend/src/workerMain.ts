// Runs only the publishing worker (no web server).
// Use with WORKER_ENABLED=false on the web server to scale them separately.
import "dotenv/config";
import { loadConfig } from "./config";
import { buildContainer } from "./container";
import { migrate } from "./db/migrate";

async function main() {
  const c = buildContainer(loadConfig());
  await migrate(c.pool);
  c.worker.start();

  const shutdown = async (signal: string) => {
    c.logger.info({ signal }, "Shutting down worker");
    await c.worker.stop();
    await c.pool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
