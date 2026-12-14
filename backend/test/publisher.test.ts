import { describe, expect, it, vi } from "vitest";
import { LinkedInApiError } from "../src/linkedin/errors";
import { PostPublisher } from "../src/worker/publisher";
import { fakePostStore, makeAccount, makePost, silentLogger } from "./helpers";

const NOW = new Date("2026-12-14T10:00:00Z");

function setup(opts: { createPost?: () => Promise<{ postUrn: string | null }>; account?: any } = {}) {
  const posts = fakePostStore();
  const linkedin = { createPost: vi.fn(opts.createPost ?? (async () => ({ postUrn: "urn:li:share:1" }))) };
  const accounts = {
    findWithToken: vi.fn(async () => ("account" in opts ? opts.account : makeAccount())),
  };
  const publisher = new PostPublisher({
    posts,
    accounts,
    linkedin,
    cipher: { decrypt: () => "plain-token" },
    retryPolicy: { baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    logger: silentLogger,
    now: () => NOW,
  });
  return { publisher, posts, linkedin };
}

describe("PostPublisher", () => {
  it("publishes and stores LinkedIn's post id", async () => {
    const { publisher, posts, linkedin } = setup();
    await publisher.process(makePost());

    expect(linkedin.createPost).toHaveBeenCalledWith({
      accessToken: "plain-token",
      memberId: "abc123",
      text: "Hello LinkedIn",
    });
    expect(posts.markPublished).toHaveBeenCalledWith(1, "urn:li:share:1");
    expect(posts.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "published", attemptNumber: 1 }));
  });

  it("schedules a retry with increasing delays on a temporary error", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("LinkedIn returned 503", "retryable", 503);
      },
    });

    await publisher.process(makePost({ attempts: 1 }));
    await publisher.process(makePost({ attempts: 3 }));

    const [first, second] = posts.scheduleRetry.mock.calls as unknown as [number, Date, string][];
    expect(first[1].getTime() - NOW.getTime()).toBe(60_000); // 1 min
    expect(second[1].getTime() - NOW.getTime()).toBe(240_000); // 4 min
    expect(posts.markFailed).not.toHaveBeenCalled();
    expect(posts.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "retry", httpStatus: 503 }));
  });

  it("respects Retry-After when it is longer than the backoff", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("429", "retryable", 429, 600_000);
      },
    });
    await publisher.process(makePost({ attempts: 1 }));
    const [, nextAt] = posts.scheduleRetry.mock.calls[0] as unknown as [number, Date];
    expect(nextAt.getTime() - NOW.getTime()).toBe(600_000);
  });

  it("fails after the last allowed attempt", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("LinkedIn returned 503: busy", "retryable", 503);
      },
    });
    await publisher.process(makePost({ attempts: 5, maxAttempts: 5 }));
    expect(posts.scheduleRetry).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("Gave up after 5 attempts"));
  });

  it("fails immediately on a permanent error", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("LinkedIn returned 422: bad content", "permanent", 422);
      },
    });
    await publisher.process(makePost());
    expect(posts.scheduleRetry).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalledWith(1, "LinkedIn returned 422: bad content");
  });

  it("does not retry an ambiguous error, so it can't post twice", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("Timed out waiting for LinkedIn's response", "ambiguous");
      },
    });
    await publisher.process(makePost());
    expect(posts.scheduleRetry).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("not retried"));
  });

  it("treats an unexpected (non-LinkedIn) error as ambiguous", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new Error("boom");
      },
    });
    await publisher.process(makePost());
    expect(posts.scheduleRetry).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalled();
  });

  it("asks to reconnect on 401", async () => {
    const { publisher, posts } = setup({
      createPost: async () => {
        throw new LinkedInApiError("LinkedIn returned 401: expired", "permanent", 401);
      },
    });
    await publisher.process(makePost());
    expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("Reconnect"));
  });

  it("fails without calling LinkedIn when the token has expired", async () => {
    const { publisher, posts, linkedin } = setup({
      account: makeAccount({ tokenExpiresAt: new Date("2026-12-01T00:00:00Z") }),
    });
    await publisher.process(makePost());
    expect(linkedin.createPost).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("expired"));
  });

  it("fails when the account is gone", async () => {
    const { publisher, posts, linkedin } = setup({ account: null });
    await publisher.process(makePost());
    expect(linkedin.createPost).not.toHaveBeenCalled();
    expect(posts.markFailed).toHaveBeenCalled();
  });

  it("never posts again if the post already has a LinkedIn id", async () => {
    const { publisher, posts, linkedin } = setup();
    await publisher.process(makePost({ linkedinPostUrn: "urn:li:share:existing" }));
    expect(linkedin.createPost).not.toHaveBeenCalled();
    expect(posts.markPublished).toHaveBeenCalledWith(1, "urn:li:share:existing");
  });
});
