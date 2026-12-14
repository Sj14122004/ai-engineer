import "dotenv/config";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { buildContainer } from "./container";
import { migrate } from "./db/migrate";

async function main() {
  const c = buildContainer(loadConfig());

  await migrate(c.pool);
  c.logger.info("Database schema is up to date");

  const app = createApp({ ...c, maxAttempts: c.config.MAX_ATTEMPTS });
  const server = app.listen(c.config.PORT, () => {
    c.logger.info(`Server running at http://localhost:${c.config.PORT}`);
  });

  if (c.config.WORKER_ENABLED) c.worker.start();

  const shutdown = async (signal: string) => {
    c.logger.info({ signal }, "Shutting down");
    await c.worker.stop();
    server.close();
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
