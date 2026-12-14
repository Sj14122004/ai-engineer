import type { Logger } from "../logger";
import { LinkedInApiError } from "../linkedin/errors";
import type { LinkedInPublisher } from "../linkedin/client";
import type { AccountWithToken } from "../repositories/accounts";
import type { Post, PostStateStore } from "../repositories/posts";
import type { TokenCipher } from "../security/tokenCipher";
import { retryDelayMs, type RetryPolicy } from "./backoff";

export interface PublisherDeps {
  posts: PostStateStore;
  accounts: { findWithToken(id: number): Promise<AccountWithToken | null> };
  cipher: Pick<TokenCipher, "decrypt">;
  linkedin: LinkedInPublisher;
  retryPolicy: RetryPolicy;
  logger: Logger;
  now?: () => Date;
}

/** Publishes one claimed post and moves it to published, failed, or back to scheduled. */
export class PostPublisher {
  private readonly now: () => Date;

  constructor(private readonly deps: PublisherDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async process(post: Post): Promise<void> {
    const { posts, logger } = this.deps;
    const log = logger.child({ postId: post.id, attempt: post.attempts });
    const startedAt = this.now();
    log.info("Publishing post");

    // Defensive: a post that already has a LinkedIn id was published before.
    if (post.linkedinPostUrn) {
      await posts.markPublished(post.id, post.linkedinPostUrn);
      log.warn({ postUrn: post.linkedinPostUrn }, "Post already had a LinkedIn id; not posting again");
      return;
    }

    const fail = async (message: string, httpStatus?: number) => {
      await posts.markFailed(post.id, message);
      await posts.recordAttempt({
        postId: post.id,
        attemptNumber: post.attempts,
        startedAt,
        outcome: "failed",
        httpStatus,
        errorMessage: message,
      });
      log.error({ httpStatus, error: message }, "Post failed");
    };

    const account = await this.deps.accounts.findWithToken(post.accountId);
    if (!account) return fail("The LinkedIn account for this post is no longer connected.");
    if (account.tokenExpiresAt.getTime() <= this.now().getTime()) {
      return fail("The LinkedIn access token has expired. Reconnect the account and schedule the post again.");
    }

    let accessToken: string;
    try {
      accessToken = this.deps.cipher.decrypt(account.accessTokenEncrypted);
    } catch {
      return fail("The stored LinkedIn token could not be decrypted. Reconnect the account.");
    }

    try {
      const { postUrn } = await this.deps.linkedin.createPost({
        accessToken,
        memberId: account.memberId,
        text: post.content,
      });
      await posts.markPublished(post.id, postUrn);
      await posts.recordAttempt({
        postId: post.id,
        attemptNumber: post.attempts,
        startedAt,
        outcome: "published",
        httpStatus: 201,
      });
      if (!postUrn) log.warn("LinkedIn confirmed the post but did not return its id");
      log.info({ postUrn }, "Post published");
    } catch (err) {
      const apiErr =
        err instanceof LinkedInApiError
          ? err
          : new LinkedInApiError(`Unexpected error: ${(err as Error)?.message ?? err}`, "ambiguous");

      if (apiErr.kind === "retryable" && post.attempts < post.maxAttempts) {
        const delay = retryDelayMs(post.attempts, this.deps.retryPolicy, apiErr.retryAfterMs);
        const nextAttemptAt = new Date(this.now().getTime() + delay);
        await posts.scheduleRetry(post.id, nextAttemptAt, apiErr.message);
        await posts.recordAttempt({
          postId: post.id,
          attemptNumber: post.attempts,
          startedAt,
          outcome: "retry",
          httpStatus: apiErr.status,
          errorMessage: apiErr.message,
        });
        log.warn(
          { httpStatus: apiErr.status, error: apiErr.message, retryInMs: delay, nextAttemptAt },
          "Temporary LinkedIn error; retry scheduled",
        );
        return;
      }

      let message = apiErr.message;
      if (apiErr.kind === "retryable") {
        message = `Gave up after ${post.attempts} attempts. Last error: ${apiErr.message}`;
      } else if (apiErr.kind === "ambiguous") {
        message = `${apiErr.message}. LinkedIn may or may not have published it, so it was not retried (to avoid a duplicate). Check your LinkedIn feed.`;
      } else if (apiErr.status === 401) {
        message = `${apiErr.message}. Reconnect the LinkedIn account.`;
      }
      await fail(message, apiErr.status);
    }
  }
}
