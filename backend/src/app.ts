import path from "node:path";
import express, { type Express } from "express";
import { pinoHttp } from "pino-http";
import type { Logger } from "./logger";
import type { WritingAssistant } from "./ai/writer";
import type { LinkedInPublisher } from "./linkedin/client";
import type { LinkedInOAuth } from "./linkedin/oauth";
import type { AccountRepository } from "./repositories/accounts";
import type { OAuthStateRepository } from "./repositories/oauthStates";
import type { PostRepository } from "./repositories/posts";
import type { TokenCipher } from "./security/tokenCipher";
import { apiRoutes } from "./http/apiRoutes";
import { authRoutes } from "./http/authRoutes";
import { errorHandler, notFoundHandler } from "./http/errors";

export interface AppDeps {
  accounts: AccountRepository;
  posts: PostRepository;
  oauthStates: OAuthStateRepository;
  oauth: LinkedInOAuth;
  cipher: TokenCipher;
  logger: Logger;
  maxAttempts: number;
  /** For likes/comments/shares of published posts. */
  linkedin?: Pick<LinkedInPublisher, "getPostStats">;
  /** "Write with AI". Null when ANTHROPIC_API_KEY isn't set. */
  writer?: WritingAssistant | null;
  frontendDir?: string;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(
    pinoHttp({
      logger: deps.logger,
      // Keep request logs short; the OAuth callback URL carries a one-time code.
      serializers: {
        req: (req) => ({ method: req.method, url: String(req.url).split("?")[0] }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
      autoLogging: { ignore: (req) => req.url === "/api/health" },
    }),
  );
  app.use(express.json({ limit: "50kb" }));

  app.use(authRoutes(deps));
  app.use(apiRoutes(deps));

  app.use(
    express.static(deps.frontendDir ?? path.join(__dirname, "..", "..", "frontend")),
  );

  app.use(notFoundHandler);
  app.use(errorHandler(deps.logger));
  return app;
}
