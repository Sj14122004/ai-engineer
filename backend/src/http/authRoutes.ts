import { randomBytes } from "node:crypto";
import { Router } from "express";
import type { Logger } from "../logger";
import type { LinkedInOAuth } from "../linkedin/oauth";
import type { AccountRepository } from "../repositories/accounts";
import type { OAuthStateRepository } from "../repositories/oauthStates";
import type { TokenCipher } from "../security/tokenCipher";

const STATE_MAX_AGE_MS = 10 * 60 * 1000;

export function authRoutes(deps: {
  oauth: LinkedInOAuth;
  oauthStates: OAuthStateRepository;
  accounts: AccountRepository;
  cipher: TokenCipher;
  logger: Logger;
}): Router {
  const router = Router();
  const log = deps.logger.child({ component: "oauth" });

  const backToApp = (res: any, params: Record<string, string>) =>
    res.redirect(`/?${new URLSearchParams(params)}`);

  // Step 1: send the user to LinkedIn's consent screen.
  router.get("/auth/linkedin", async (_req, res) => {
    const state = randomBytes(24).toString("base64url");
    await deps.oauthStates.create(state);
    res.redirect(deps.oauth.authorizationUrl(state));
  });

  // Step 2: LinkedIn sends the user back here with a one-time code.
  router.get("/auth/linkedin/callback", async (req, res) => {
    const { code, state, error, error_description } = req.query as Record<string, string | undefined>;

    if (error) {
      log.warn({ error, error_description }, "LinkedIn login was cancelled or refused");
      return backToApp(res, { oauth_error: error_description || error });
    }
    if (!state || !(await deps.oauthStates.consume(state, STATE_MAX_AGE_MS))) {
      log.warn("OAuth callback with missing, reused or expired state");
      return backToApp(res, { oauth_error: "Login link expired or invalid. Please try again." });
    }
    if (!code) {
      return backToApp(res, { oauth_error: "LinkedIn did not return an authorization code." });
    }

    try {
      const token = await deps.oauth.exchangeCode(code);
      const profile = await deps.oauth.fetchProfile(token.accessToken);
      const account = await deps.accounts.upsert({
        memberId: profile.memberId,
        displayName: profile.name,
        accessTokenEncrypted: deps.cipher.encrypt(token.accessToken),
        tokenExpiresAt: new Date(Date.now() + token.expiresInSeconds * 1000),
        scopes: token.scope,
      });
      log.info({ accountId: account.id, expiresAt: account.tokenExpiresAt }, "LinkedIn account connected");
      return backToApp(res, { connected: String(account.id) });
    } catch (err) {
      log.error({ err }, "LinkedIn connection failed");
      return backToApp(res, { oauth_error: "Could not connect your LinkedIn account. Please try again." });
    }
  });

  return router;
}
