import type { Logger } from "../logger";
import { LinkedInApiError } from "../linkedin/errors";
import type { LinkedInPublisher } from "../linkedin/client";
import type { AccountWithToken } from "../repositories/accounts";
import type { MediaStore } from "../repositories/media";
import type { Post, PostStateStore } from "../repositories/posts";
import type { TokenCipher } from "../security/tokenCipher";
import { retryDelayMs, type RetryPolicy } from "./backoff";

export interface PublisherDeps {
  posts: PostStateStore;
  accounts: { findWithToken(id: number): Promise<AccountWithToken | null> };
  media: MediaStore;
  cipher: Pick<TokenCipher, "decrypt">;
  linkedin: LinkedInPublisher;
  retryPolicy: RetryPolicy;
  logger: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for LinkedIn to process an upload within one attempt. */
  mediaWaitMs?: { image: number; video: number };
  mediaPollMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Publishes one claimed post and moves it to published, failed, or back to scheduled. */
export class PostPublisher {
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PublisherDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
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

    const fail = async (message: string, httpStatus?: number, outcomeUnknown = false) => {
      await posts.markFailed(post.id, message, ...(outcomeUnknown ? [true] : []));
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

    // Step 1: photo/video. Nothing is visible on LinkedIn yet, so any upload
    // problem is safe to retry (worst case: an unused upload on LinkedIn).
    let mediaUrns: string[];
    try {
      mediaUrns = await this.prepareMedia(post.id, accessToken, account.memberId, log);
    } catch (err) {
      const apiErr = toApiError(err);
      const safe = apiErr.kind === "ambiguous"
        ? new LinkedInApiError(apiErr.message, "retryable", apiErr.status, apiErr.retryAfterMs)
        : apiErr;
      return this.handleError(post, safe, startedAt, log, fail);
    }

    // Step 2: the post itself.
    try {
      const { postUrn } = await this.deps.linkedin.createPost({
        accessToken,
        memberId: account.memberId,
        text: post.content,
        mediaUrns,
      });
      await posts.markPublished(post.id, postUrn);
      await posts.recordAttempt({
        postId: post.id,
        attemptNumber: post.attempts,
        startedAt,
        outcome: "published",
        httpStatus: 201,
      });
      if (mediaUrns.length > 0) await this.deps.media.clearData(post.id);
      if (!postUrn) log.warn("LinkedIn confirmed the post but did not return its id");
      log.info({ postUrn }, "Post published");
    } catch (err) {
      await this.handleError(post, toApiError(err), startedAt, log, fail);
    }
  }

  /**
   * Uploads each of the post's files once (a retry reuses what was already
   * uploaded) and waits until LinkedIn can use them. Empty if the post has none.
   */
  private async prepareMedia(postId: number, accessToken: string, memberId: string, log: Logger): Promise<string[]> {
    const { media, linkedin } = this.deps;
    const files = await media.findForPublish(postId);
    const labelOf = (i: number) =>
      files.length > 1 ? `photo ${i + 1}` : files[i]!.mediaType === "image" ? "photo" : "video";
    const urns: string[] = [];
    for (const [i, file] of files.entries()) {
      const label = labelOf(i);
      let urn = file.linkedinAssetUrn;
      if (!urn) {
        if (!file.data) {
          throw new LinkedInApiError(`The ${label} file is missing. Schedule the post again.`, "permanent");
        }
        urn =
          file.mediaType === "image"
            ? await linkedin.uploadImage({ accessToken, memberId, data: file.data })
            : await linkedin.uploadVideo({ accessToken, memberId, data: file.data });
        await media.saveAssetUrn(postId, file.position, urn);
        log.info({ urn, bytes: file.data.length }, `Uploaded ${label} to LinkedIn`);
      } else {
        log.info({ urn }, `Reusing ${label} already uploaded to LinkedIn`);
      }
      urns.push(urn);
    }

    for (const [i, urn] of urns.entries()) {
      await this.waitUntilAvailable(accessToken, urn, files[i]!.mediaType, labelOf(i));
    }
    return urns;
  }

  private async waitUntilAvailable(accessToken: string, urn: string, type: "image" | "video", label: string): Promise<void> {
    const waits = this.deps.mediaWaitMs ?? { image: 30_000, video: 90_000 };
    const deadline = this.now().getTime() + waits[type];
    const pollMs = this.deps.mediaPollMs ?? 3_000;
    for (;;) {
      const status = await this.deps.linkedin.getMediaStatus({ accessToken, urn });
      if (status === "AVAILABLE") return;
      if (status === "FAILED") {
        throw new LinkedInApiError(`LinkedIn could not process the ${label}. Try a different file.`, "permanent");
      }
      if (this.now().getTime() >= deadline) {
        throw new LinkedInApiError(`LinkedIn is still processing the ${label}`, "retryable");
      }
      await this.sleep(pollMs);
    }
  }

  private async handleError(
    post: Post,
    apiErr: LinkedInApiError,
    startedAt: Date,
    log: Logger,
    fail: (message: string, httpStatus?: number, outcomeUnknown?: boolean) => Promise<void>,
  ): Promise<void> {
    if (apiErr.kind === "retryable" && post.attempts < post.maxAttempts) {
      const delay = retryDelayMs(post.attempts, this.deps.retryPolicy, apiErr.retryAfterMs);
      const nextAttemptAt = new Date(this.now().getTime() + delay);
      await this.deps.posts.scheduleRetry(post.id, nextAttemptAt, apiErr.message);
      await this.deps.posts.recordAttempt({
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
    await fail(message, apiErr.status, apiErr.kind === "ambiguous");
  }
}

function toApiError(err: unknown): LinkedInApiError {
  return err instanceof LinkedInApiError
    ? err
    : new LinkedInApiError(`Unexpected error: ${(err as Error)?.message ?? err}`, "ambiguous");
}
