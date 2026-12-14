import { describe, expect, it, vi } from "vitest";
import type { MediaStatus } from "../src/linkedin/client";
import { LinkedInApiError } from "../src/linkedin/errors";
import type { MediaForPublish } from "../src/repositories/media";
import { PostPublisher } from "../src/worker/publisher";
import { fakePostStore, makeAccount, makePost, silentLogger } from "./helpers";

const NOW = new Date("2026-12-14T10:00:00Z");

function setup(
  opts: {
    createPost?: () => Promise<{ postUrn: string | null }>;
    account?: any;
    media?: MediaForPublish[];
    uploadImage?: () => Promise<string>;
    mediaStatuses?: MediaStatus[];
  } = {},
) {
  const posts = fakePostStore();
  const statuses = [...(opts.mediaStatuses ?? ["AVAILABLE"])];
  const linkedin = {
    createPost: vi.fn(opts.createPost ?? (async () => ({ postUrn: "urn:li:share:1" }))),
    uploadImage: vi.fn(opts.uploadImage ?? (async () => "urn:li:image:new")),
    uploadVideo: vi.fn(async () => "urn:li:video:new"),
    getMediaStatus: vi.fn(async (): Promise<MediaStatus> => (statuses.length > 1 ? statuses.shift()! : statuses[0])),
    getPostStats: vi.fn(),
  };
  const media = {
    findForPublish: vi.fn(async () => opts.media ?? []),
    saveAssetUrn: vi.fn(async () => {}),
    clearData: vi.fn(async () => {}),
  };
  const accounts = {
    findWithToken: vi.fn(async () => ("account" in opts ? opts.account : makeAccount())),
  };
  let clock = NOW.getTime();
  const publisher = new PostPublisher({
    posts,
    accounts,
    media,
    linkedin,
    cipher: { decrypt: () => "plain-token" },
    retryPolicy: { baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    logger: silentLogger,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    mediaWaitMs: { image: 30_000, video: 90_000 },
    mediaPollMs: 3_000,
  });
  return { publisher, posts, linkedin, media };
}

const photo = (overrides: Partial<MediaForPublish> = {}): MediaForPublish => ({
  position: 0,
  mediaType: "image",
  mimeType: "image/png",
  fileName: "chart.png",
  data: Buffer.from("png-bytes"),
  linkedinAssetUrn: null,
  ...overrides,
});

describe("PostPublisher", () => {
  it("publishes and stores LinkedIn's post id", async () => {
    const { publisher, posts, linkedin } = setup();
    await publisher.process(makePost());

    expect(linkedin.createPost).toHaveBeenCalledWith({
      accessToken: "plain-token",
      memberId: "abc123",
      text: "Hello LinkedIn",
      mediaUrns: [],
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
    expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("not retried"), true);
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

    it("uploads the photo, attaches it, then frees the stored file", async () => {
      const { publisher, posts, linkedin, media } = setup({ media: [photo()] });
      await publisher.process(makePost());

      expect(linkedin.uploadImage).toHaveBeenCalledWith({
        accessToken: "plain-token",
        memberId: "abc123",
        data: Buffer.from("png-bytes"),
      });
      expect(media.saveAssetUrn).toHaveBeenCalledWith(1, 0, "urn:li:image:new");
      expect(linkedin.createPost).toHaveBeenCalledWith(expect.objectContaining({ mediaUrns: ["urn:li:image:new"] }));
      expect(posts.markPublished).toHaveBeenCalledWith(1, "urn:li:share:1");
      expect(media.clearData).toHaveBeenCalledWith(1);
    });

    it("uploads every photo of a multi-photo post, in order", async () => {
      let n = 0;
      const { publisher, linkedin, media } = setup({
        media: [photo(), photo({ position: 1 }), photo({ position: 2, linkedinAssetUrn: "urn:li:image:kept", data: null })],
        uploadImage: async () => `urn:li:image:${++n}`,
      });
      await publisher.process(makePost());
      expect(linkedin.uploadImage).toHaveBeenCalledTimes(2);
      expect(media.saveAssetUrn).toHaveBeenCalledWith(1, 1, "urn:li:image:2");
      expect(linkedin.createPost).toHaveBeenCalledWith(
        expect.objectContaining({ mediaUrns: ["urn:li:image:1", "urn:li:image:2", "urn:li:image:kept"] }),
      );
    });

    it("names the photo that LinkedIn couldn't process", async () => {
      const { publisher, posts } = setup({
        media: [photo(), photo({ position: 1 })],
        mediaStatuses: ["AVAILABLE", "FAILED"],
      });
      await publisher.process(makePost());
      expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("photo 2"));
    });

    it("uploads videos with the video API", async () => {
      const { publisher, linkedin } = setup({
        media: [photo({ mediaType: "video", mimeType: "video/mp4", fileName: "demo.mp4" })],
      });
      await publisher.process(makePost());
      expect(linkedin.uploadVideo).toHaveBeenCalled();
      expect(linkedin.uploadImage).not.toHaveBeenCalled();
      expect(linkedin.createPost).toHaveBeenCalledWith(expect.objectContaining({ mediaUrns: ["urn:li:video:new"] }));
    });

    it("reuses an earlier upload on retry instead of uploading again", async () => {
      const { publisher, linkedin } = setup({ media: [photo({ data: null, linkedinAssetUrn: "urn:li:image:old" })] });
      await publisher.process(makePost({ attempts: 2 }));
      expect(linkedin.uploadImage).not.toHaveBeenCalled();
      expect(linkedin.createPost).toHaveBeenCalledWith(expect.objectContaining({ mediaUrns: ["urn:li:image:old"] }));
    });

    it("waits while LinkedIn processes the upload", async () => {
      const { publisher, linkedin } = setup({ media: [photo()], mediaStatuses: ["PROCESSING", "PROCESSING", "AVAILABLE"] });
      await publisher.process(makePost());
      expect(linkedin.getMediaStatus).toHaveBeenCalledTimes(3);
      expect(linkedin.createPost).toHaveBeenCalled();
    });

    it("retries later if processing takes too long, without posting", async () => {
      const { publisher, posts, linkedin } = setup({
        media: [photo({ mediaType: "video", mimeType: "video/mp4" })],
        mediaStatuses: ["PROCESSING"],
      });
      await publisher.process(makePost());
      expect(linkedin.createPost).not.toHaveBeenCalled();
      expect(posts.scheduleRetry).toHaveBeenCalledWith(1, expect.any(Date), expect.stringContaining("still processing"));
    });

    it("fails if LinkedIn can't process the file", async () => {
      const { publisher, posts, linkedin } = setup({ media: [photo()], mediaStatuses: ["FAILED"] });
      await publisher.process(makePost());
      expect(linkedin.createPost).not.toHaveBeenCalled();
      expect(posts.markFailed).toHaveBeenCalledWith(1, expect.stringContaining("could not process the photo"));
    });

    it("retries a timed-out upload: no post exists yet, so it can't duplicate", async () => {
      const { publisher, posts, linkedin } = setup({
        media: [photo()],
        uploadImage: async () => {
          throw new LinkedInApiError("Upload photo: Timed out", "ambiguous");
        },
      });
      await publisher.process(makePost());
      expect(linkedin.createPost).not.toHaveBeenCalled();
      expect(posts.scheduleRetry).toHaveBeenCalled();
      expect(posts.markFailed).not.toHaveBeenCalled();
    });
});
