import type { Pool } from "pg";
import { ClaudeWritingAssistant, type WritingAssistant } from "./ai/writer";
import type { Config } from "./config";
import { createPool } from "./db/pool";
import { HttpLinkedInClient } from "./linkedin/client";
import { LinkedInOAuth } from "./linkedin/oauth";
import { createLogger, type Logger } from "./logger";
import { AccountRepository } from "./repositories/accounts";
import { MediaRepository } from "./repositories/media";
import { OAuthStateRepository } from "./repositories/oauthStates";
import { PostRepository } from "./repositories/posts";
import { TokenCipher } from "./security/tokenCipher";
import { PostPublisher } from "./worker/publisher";
import { PublishWorker } from "./worker/worker";

/** Builds every service from config. Shared by the server and the standalone worker. */
export function buildContainer(config: Config) {
  const logger: Logger = createLogger({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const pool: Pool = createPool(config.DATABASE_URL, config.DATABASE_SSL);
  pool.on("error", (err) => logger.error({ err }, "Idle database connection error"));

  const cipher = new TokenCipher(config.TOKEN_ENCRYPTION_KEY);
  const accounts = new AccountRepository(pool);
  const posts = new PostRepository(pool);
  const oauthStates = new OAuthStateRepository(pool);
  const media = new MediaRepository(pool);

  const oauth = new LinkedInOAuth({
    clientId: config.LINKEDIN_CLIENT_ID,
    clientSecret: config.LINKEDIN_CLIENT_SECRET,
    redirectUri: config.LINKEDIN_REDIRECT_URI,
    scopes: config.LINKEDIN_SCOPES,
  });
  const linkedin = new HttpLinkedInClient({
    apiVersion: config.LINKEDIN_API_VERSION,
    timeoutMs: config.LINKEDIN_REQUEST_TIMEOUT_MS,
  });

  const publisher = new PostPublisher({
    posts,
    accounts,
    media,
    cipher,
    linkedin,
    logger,
    retryPolicy: { baseDelayMs: config.RETRY_BASE_DELAY_MS, maxDelayMs: config.RETRY_MAX_DELAY_MS },
  });
  const worker = new PublishWorker({
    posts,
    publisher,
    logger,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    processingTimeoutMs: config.PROCESSING_TIMEOUT_MS,
  });

  const writer: WritingAssistant | null = config.ANTHROPIC_API_KEY
    ? new ClaudeWritingAssistant(config.ANTHROPIC_API_KEY, logger)
    : null;

  return { config, logger, pool, cipher, accounts, posts, oauthStates, oauth, linkedin, publisher, worker, media, writer };
}
