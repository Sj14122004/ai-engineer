/**
 * Integration tests against a real PostgreSQL database.
 * Set TEST_DATABASE_URL (a throwaway database: its tables are dropped!) to run them.
 */
import "dotenv/config";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AiError } from "../src/ai/writer";
import { createApp } from "../src/app";
import { LinkedInApiError } from "../src/linkedin/errors";
import { createPool } from "../src/db/pool";
import { migrate } from "../src/db/migrate";
import { LinkedInOAuth } from "../src/linkedin/oauth";
import { AccountRepository } from "../src/repositories/accounts";
import { MediaRepository } from "../src/repositories/media";
import { OAuthStateRepository } from "../src/repositories/oauthStates";
import { PostRepository } from "../src/repositories/posts";
import { TokenCipher } from "../src/security/tokenCipher";
import { TEST_KEY, silentLogger } from "./helpers";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("database integration", () => {
  const pool = createPool(url ?? "");
  const accounts = new AccountRepository(pool);
  const posts = new PostRepository(pool);
  const oauthStates = new OAuthStateRepository(pool);
  const cipher = new TokenCipher(TEST_KEY);

  // LinkedIn's OAuth endpoints, faked.
  const fakeFetch = async (input: string | URL | Request) => {
    const u = String(input);
    if (u.includes("/oauth/v2/accessToken")) {
      return Response.json({ access_token: "real-access-token", expires_in: 5_184_000, scope: "openid,profile,w_member_social" });
    }
    if (u.includes("/v2/userinfo")) return Response.json({ sub: "member-42", name: "Ada Lovelace" });
    return new Response("not found", { status: 404 });
  };
  const oauth = new LinkedInOAuth(
    { clientId: "cid", clientSecret: "secret", redirectUri: "http://localhost:3000/auth/linkedin/callback", scopes: "openid profile w_member_social" },
    fakeFetch as typeof fetch,
  );
  const app = createApp({ accounts, posts, oauthStates, oauth, cipher, logger: silentLogger, maxAttempts: 5 });

  let accountId: number;
  const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();

  beforeAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS post_media, post_attempts, scheduled_posts, oauth_states, linkedin_accounts CASCADE`);
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE post_media, post_attempts, scheduled_posts, oauth_states, linkedin_accounts RESTART IDENTITY CASCADE`);
    const account = await accounts.upsert({
      memberId: "abc123",
      displayName: "Test",
      accessTokenEncrypted: cipher.encrypt("tok"),
      tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
      scopes: "w_member_social",
    });
    accountId = account.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  async function insertDuePost(key: string) {
    const { post } = await posts.create({
      accountId,
      content: `post ${key}`,
      scheduledAt: new Date(Date.now() - 1000),
      idempotencyKey: key,
      maxAttempts: 5,
    });
    return post;
  }

  describe("PostRepository", () => {
    it("returns the existing post for a repeated idempotency key", async () => {
      const a = await posts.create({ accountId, content: "x", scheduledAt: new Date(), idempotencyKey: "k", maxAttempts: 5 });
      const b = await posts.create({ accountId, content: "x", scheduledAt: new Date(), idempotencyKey: "k", maxAttempts: 5 });
      expect(a.created).toBe(true);
      expect(b.created).toBe(false);
      expect(b.post.id).toBe(a.post.id);
    });

    it("never lets two workers claim the same post", async () => {
      for (let i = 0; i < 5; i++) await insertDuePost(`k${i}`);
      const claims = await Promise.all(Array.from({ length: 20 }, () => posts.claimNextDue()));
      const ids = claims.filter(Boolean).map((p) => p!.id);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
      expect(claims.filter(Boolean).every((p) => p!.status === "processing" && p!.attempts === 1)).toBe(true);
    });

    it("does not claim posts that are not due yet", async () => {
      await posts.create({ accountId, content: "later", scheduledAt: new Date(Date.now() + 60_000), idempotencyKey: "later", maxAttempts: 5 });
      expect(await posts.claimNextDue()).toBeNull();
    });

    it("only changes status of a post the worker holds", async () => {
      const post = await insertDuePost("a");
      // still "scheduled", not claimed:
      expect(await posts.markPublished(post.id, "urn:li:share:1")).toBe(false);
      await posts.claimNextDue();
      expect(await posts.markPublished(post.id, "urn:li:share:1")).toBe(true);
      // already published: a second publish result is ignored
      expect(await posts.markFailed(post.id, "late error")).toBe(false);
      expect((await posts.findById(post.id))!.status).toBe("published");
    });

    it("puts a retried post back in the queue for later", async () => {
      const post = await insertDuePost("r");
      await posts.claimNextDue();
      await posts.scheduleRetry(post.id, new Date(Date.now() + 60_000), "503");
      const after = (await posts.findById(post.id))!;
      expect(after.status).toBe("scheduled");
      expect(after.lastError).toBe("503");
      expect(await posts.claimNextDue()).toBeNull(); // not due for another minute
    });

    it("fails posts stuck in processing instead of retrying them", async () => {
      const post = await insertDuePost("s");
      await posts.claimNextDue();
      await pool.query(`UPDATE scheduled_posts SET locked_at = now() - interval '1 hour' WHERE id = $1`, [post.id]);
      const stuck = await posts.failStuck(600_000, "interrupted");
      expect(stuck.map((p) => p.id)).toEqual([post.id]);
      expect((await posts.findById(post.id))!.status).toBe("failed");
    });

    it("rejects the same LinkedIn post id on two posts", async () => {
      const a = await insertDuePost("u1");
      const b = await insertDuePost("u2");
      await posts.claimNextDue();
      await posts.claimNextDue();
      await posts.markPublished(a.id, "urn:li:share:same");
      await expect(posts.markPublished(b.id, "urn:li:share:same")).rejects.toThrow();
    });
  });

  describe("POST /api/posts", () => {
    it("schedules a post", async () => {
      const res = await request(app)
        .post("/api/posts")
        .send({ accountId, content: "Shipping today!", scheduledAt: inOneHour() });
      expect(res.status).toBe(201);
      expect(res.body.post).toMatchObject({ status: "scheduled", content: "Shipping today!", attempts: 0 });
    });

    it("returns the same post when the form is submitted twice", async () => {
      const body = { accountId, content: "Once only", scheduledAt: inOneHour() };
      const first = await request(app).post("/api/posts").send(body);
      const second = await request(app).post("/api/posts").send(body);
      expect(second.status).toBe(200);
      expect(second.body.duplicate).toBe(true);
      expect(second.body.post.id).toBe(first.body.post.id);
    });

    it("honours an Idempotency-Key header", async () => {
      const when = inOneHour();
      const first = await request(app).post("/api/posts").set("Idempotency-Key", "abc").send({ accountId, content: "A", scheduledAt: when });
      const again = await request(app).post("/api/posts").set("Idempotency-Key", "abc").send({ accountId, content: "A", scheduledAt: when });
      const clash = await request(app).post("/api/posts").set("Idempotency-Key", "abc").send({ accountId, content: "B", scheduledAt: when });
      expect(first.status).toBe(201);
      expect(again.body.post.id).toBe(first.body.post.id);
      expect(clash.status).toBe(409);
    });

    it("validates input", async () => {
      const res = await request(app).post("/api/posts").send({ accountId, content: "  ", scheduledAt: "tomorrow" });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toHaveProperty("content");
      expect(res.body.error.details).toHaveProperty("scheduledAt");
    });

    it("rejects a time in the past", async () => {
      const res = await request(app)
        .post("/api/posts")
        .send({ accountId, content: "late", scheduledAt: new Date(Date.now() - 3_600_000).toISOString() });
      expect(res.status).toBe(400);
    });

    it("rejects content over 3000 characters", async () => {
      const res = await request(app).post("/api/posts").send({ accountId, content: "x".repeat(3001), scheduledAt: inOneHour() });
      expect(res.status).toBe(400);
    });

    it("rejects an unknown account", async () => {
      const res = await request(app).post("/api/posts").send({ accountId: 9999, content: "hi", scheduledAt: inOneHour() });
      expect(res.status).toBe(404);
    });

    it("rejects a time after the token expires", async () => {
      const res = await request(app)
        .post("/api/posts")
        .send({ accountId, content: "far", scheduledAt: new Date(Date.now() + 90 * 86_400_000).toISOString() });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("token_expires_first");
    });

    it("rejects malformed JSON", async () => {
      const res = await request(app).post("/api/posts").set("Content-Type", "application/json").send("{bad");
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/posts with a photo or video", () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
    const MP4 = Buffer.concat([Buffer.from("\0\0\0\x18ftypmp42", "latin1"), Buffer.alloc(100, 2)]);

    it("stores the file with the post", async () => {
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Look at this chart")
        .field("scheduledAt", inOneHour())
        .attach("media", PNG, "chart.png");
      expect(res.status).toBe(201);
      expect(res.body.post.media).toEqual([{ mediaType: "image", mimeType: "image/png", fileName: "chart.png", sizeBytes: PNG.length }]);

      const media = new MediaRepository(pool);
      const stored = await media.findForPublish(res.body.post.id);
      expect(stored).toHaveLength(1);
      expect(stored[0]!.data!.equals(PNG)).toBe(true);
    });

    it("accepts an MP4 video", async () => {
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Demo video")
        .field("scheduledAt", inOneHour())
        .attach("media", MP4, "demo.mp4");
      expect(res.status).toBe(201);
      expect(res.body.post.media[0].mediaType).toBe("video");
    });

    it("stores several photos in order", async () => {
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Three charts")
        .field("scheduledAt", inOneHour())
        .attach("media", PNG, "a.png")
        .attach("media", PNG, "b.png")
        .attach("media", PNG, "c.png");
      expect(res.status).toBe(201);
      expect(res.body.post.media.map((m: any) => m.fileName)).toEqual(["a.png", "b.png", "c.png"]);
      const stored = await new MediaRepository(pool).findForPublish(res.body.post.id);
      expect(stored.map((m) => m.position)).toEqual([0, 1, 2]);
    });

    it("rejects a video mixed with photos", async () => {
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Mixed")
        .field("scheduledAt", inOneHour())
        .attach("media", PNG, "a.png")
        .attach("media", MP4, "b.mp4");
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_media_set");
      expect((await posts.list()).length).toBe(0);
    });

    it("rejects more than 20 photos", async () => {
      let req = request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Too many")
        .field("scheduledAt", inOneHour());
      for (let i = 0; i < 21; i++) req = req.attach("media", PNG, `p${i}.png`);
      const res = await req;
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("too_many_files");
    });

    it("rejects unsupported files, even if renamed", async () => {
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "pdf")
        .field("scheduledAt", inOneHour())
        .attach("media", Buffer.from("%PDF-1.7 ..."), "fake.png");
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("unsupported_media");
    });

    it("rejects a photo over 8 MB", async () => {
      const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]);
      const res = await request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "big")
        .field("scheduledAt", inOneHour())
        .attach("media", big, "big.png");
      expect(res.status).toBe(413);
    });

    it("treats the same text, time and file as a duplicate", async () => {
      const when = inOneHour();
      const send = () =>
        request(app)
          .post("/api/posts")
          .field("accountId", String(accountId))
          .field("content", "Same")
          .field("scheduledAt", when)
          .attach("media", PNG, "chart.png");
      const first = await send();
      const second = await send();
      expect(second.status).toBe(200);
      expect(second.body.post.id).toBe(first.body.post.id);
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM post_media`);
      expect(rows[0].n).toBe(1);
    });
  });

  describe("POST /api/posts/:id/retry", () => {
    async function failedPost(key: string, outcomeUnknown: boolean) {
      const post = await insertDuePost(key);
      await posts.claimNextDue();
      await posts.recordAttempt({ postId: post.id, attemptNumber: 1, startedAt: new Date(), outcome: "failed", errorMessage: "x" });
      await posts.markFailed(post.id, "boom", outcomeUnknown);
      return post;
    }

    it("puts a failed post back in the queue, keeping its history", async () => {
      const post = await failedPost("f1", false);
      const res = await request(app).post(`/api/posts/${post.id}/retry`).send({});
      expect(res.status).toBe(200);
      expect(res.body.post).toMatchObject({ status: "scheduled", attempts: 1, maxAttempts: 6, lastError: null });

      const claimed = await posts.claimNextDue(); // due right away
      expect(claimed!.id).toBe(post.id);
      expect(claimed!.attempts).toBe(2); // attempt numbers keep counting
    });

    it("asks for confirmation when LinkedIn may already have the post", async () => {
      const post = await failedPost("f2", true);
      const blocked = await request(app).post(`/api/posts/${post.id}/retry`).send({});
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe("outcome_unknown");

      const ok = await request(app).post(`/api/posts/${post.id}/retry`).send({ confirmOutcomeUnknown: true });
      expect(ok.status).toBe(200);
      expect(ok.body.post.outcomeUnknown).toBe(false);
    });

    it("refuses posts that are not failed", async () => {
      const post = await insertDuePost("f3");
      const res = await request(app).post(`/api/posts/${post.id}/retry`).send({});
      expect(res.status).toBe(409);
    });

    it("marks posts stuck mid-publish as outcome unknown", async () => {
      const post = await insertDuePost("f4");
      await posts.claimNextDue();
      await pool.query(`UPDATE scheduled_posts SET locked_at = now() - interval '1 hour' WHERE id = $1`, [post.id]);
      await posts.failStuck(600_000, "interrupted");
      expect((await posts.findById(post.id))!.outcomeUnknown).toBe(true);
    });
  });

  describe("deleting failed posts", () => {
    async function makeFailed(key: string) {
      const post = await insertDuePost(key);
      await posts.claimNextDue();
      await posts.recordAttempt({ postId: post.id, attemptNumber: 1, startedAt: new Date(), outcome: "failed", errorMessage: "x" });
      await posts.markFailed(post.id, "boom");
      return post;
    }

    it("deletes one failed post with its history", async () => {
      const post = await makeFailed("d1");
      const res = await request(app).delete(`/api/posts/${post.id}`);
      expect(res.status).toBe(204);
      expect(await posts.findById(post.id)).toBeNull();
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM post_attempts WHERE post_id = $1`, [post.id]);
      expect(rows[0].n).toBe(0);
    });

    it("won't delete a post that is being published", async () => {
      const post = await insertDuePost("d2");
      await posts.claimNextDue();
      expect((await request(app).delete(`/api/posts/${post.id}`)).status).toBe(409);
      expect(await posts.findById(post.id)).not.toBeNull();
      expect((await request(app).delete(`/api/posts/99999`)).status).toBe(404);
    });

    it("clears all failed posts and nothing else", async () => {
      await makeFailed("d3");
      await makeFailed("d4");
      const keep = await insertDuePost("d5");
      const res = await request(app).delete(`/api/posts?status=failed`);
      expect(res.body).toEqual({ deleted: 2 });
      const left = await posts.list();
      expect(left.map((p) => p.id)).toEqual([keep.id]);
    });

    it("requires the failed filter to clear", async () => {
      expect((await request(app).delete(`/api/posts`)).status).toBe(400);
    });
  });

  describe("editing, cancelling and deleting scheduled posts", () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50, 1)]);
    const inTwoHours = () => new Date(Date.now() + 7_200_000).toISOString();

    async function schedule(withPhoto = false) {
      let req = request(app)
        .post("/api/posts")
        .field("accountId", String(accountId))
        .field("content", "Original text")
        .field("scheduledAt", inOneHour());
      if (withPhoto) req = req.attach("media", PNG, "old.png");
      return (await req).body.post;
    }

    it("edits the text and time, keeping the photo", async () => {
      const post = await schedule(true);
      const when = inTwoHours();
      const res = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "New text")
        .field("scheduledAt", when);
      expect(res.status).toBe(200);
      expect(res.body.post.content).toBe("New text");
      expect(new Date(res.body.post.scheduledAt).toISOString()).toBe(when);
      expect(new Date(res.body.post.nextAttemptAt).toISOString()).toBe(when);
      expect(res.body.post.media).toHaveLength(1);
    });

    it("replaces or removes the photos", async () => {
      const post = await schedule(true);
      const replaced = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "x")
        .field("scheduledAt", inTwoHours())
        .attach("media", PNG, "new1.png")
        .attach("media", PNG, "new2.png");
      expect(replaced.body.post.media.map((m: any) => m.fileName)).toEqual(["new1.png", "new2.png"]);

      const removed = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "x")
        .field("scheduledAt", inTwoHours())
        .field("removeMedia", "true");
      expect(removed.body.post.media).toEqual([]);
    });

    it("cancels a scheduled post so the worker skips it, and can reschedule it", async () => {
      const post = await insertDuePost("c1");
      const res = await request(app).post(`/api/posts/${post.id}/cancel`);
      expect(res.status).toBe(200);
      expect(res.body.post.status).toBe("cancelled");
      expect(await posts.claimNextDue()).toBeNull();
      expect((await request(app).post(`/api/posts/${post.id}/cancel`)).status).toBe(409);

      const again = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "Back on")
        .field("scheduledAt", inOneHour());
      expect(again.body.post.status).toBe("scheduled");
    });

    it("won't edit a post the worker is publishing", async () => {
      const post = await insertDuePost("c2");
      await posts.claimNextDue();
      const res = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "Too late")
        .field("scheduledAt", inOneHour());
      expect(res.status).toBe(409);
      expect((await posts.findById(post.id))!.content).toBe("post c2");
    });

    it("validates edits like new posts", async () => {
      const post = await schedule();
      const past = await request(app)
        .patch(`/api/posts/${post.id}`)
        .field("content", "x")
        .field("scheduledAt", new Date(Date.now() - 3_600_000).toISOString());
      expect(past.status).toBe(400);
      expect((await request(app).patch(`/api/posts/99999`).field("content", "x").field("scheduledAt", inOneHour())).status).toBe(404);
    });

    it("deletes scheduled and cancelled posts", async () => {
      const a = await schedule();
      const b = await insertDuePost("c3");
      await posts.cancel(b.id);
      expect((await request(app).delete(`/api/posts/${a.id}`)).status).toBe(204);
      expect((await request(app).delete(`/api/posts/${b.id}`)).status).toBe(204);
      expect(await posts.list()).toEqual([]);
    });
  });

  describe("post stats and AI writing", () => {
    const getPostStats = vi.fn();
    const suggest = vi.fn();
    const fullApp = createApp({
      accounts,
      posts,
      oauthStates,
      oauth,
      cipher,
      logger: silentLogger,
      maxAttempts: 5,
      linkedin: { getPostStats },
      writer: { suggest },
    });

    async function publishedPost() {
      const post = await insertDuePost("s1");
      await posts.claimNextDue();
      await posts.markPublished(post.id, "urn:li:share:77");
      return post;
    }

    it("returns likes, comments and shares", async () => {
      const post = await publishedPost();
      getPostStats.mockResolvedValueOnce({ reactions: 3, reactionsByType: { LIKE: 3 }, comments: 1, reshares: 0 });
      const res = await request(fullApp).get(`/api/posts/${post.id}/stats`);
      expect(res.body).toEqual({
        available: true,
        stats: { reactions: 3, reactionsByType: { LIKE: 3 }, comments: 1, reshares: 0 },
        url: "https://www.linkedin.com/feed/update/urn:li:share:77/",
      });
      expect(getPostStats).toHaveBeenCalledWith({ accessToken: "tok", postUrn: "urn:li:share:77" });
    });

    it("explains when LinkedIn doesn't allow reading stats", async () => {
      const post = await publishedPost();
      getPostStats.mockRejectedValueOnce(new LinkedInApiError("no", "permanent", 403));
      const res = await request(fullApp).get(`/api/posts/${post.id}/stats`);
      expect(res.status).toBe(200);
      expect(res.body.available).toBe(false);
      expect(res.body.reason).toContain("Open the post on LinkedIn");
    });

    it("only has stats for published posts", async () => {
      const post = await insertDuePost("s2");
      expect((await request(fullApp).get(`/api/posts/${post.id}/stats`)).status).toBe(409);
    });

    it("says when AI writing has no API key", async () => {
      expect((await request(app).get("/api/ai/status")).body).toEqual({ configured: false });
      const res = await request(app).post("/api/ai/assist").send({ action: "shorten", text: "hello" });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("ai_not_configured");
      expect(res.body.error.message).toContain("ANTHROPIC_API_KEY");
    });

    it("returns AI suggestions when set up", async () => {
      expect((await request(fullApp).get("/api/ai/status")).body).toEqual({ configured: true });
      suggest.mockResolvedValueOnce(["Shorter post"]);
      const res = await request(fullApp).post("/api/ai/assist").send({ action: "shorten", text: "A long post" });
      expect(res.body).toEqual({ suggestions: ["Shorter post"] });
      expect(suggest).toHaveBeenCalledWith("shorten", "A long post");
    });

    it("validates AI requests and passes AI errors on clearly", async () => {
      expect((await request(fullApp).post("/api/ai/assist").send({ action: "nope", text: "x" })).status).toBe(400);
      expect((await request(fullApp).post("/api/ai/assist").send({ action: "hooks", text: "  " })).status).toBe(400);
      suggest.mockRejectedValueOnce(new AiError("The AI is busy right now. Try again in a minute.", 429, "ai_rate_limited"));
      const res = await request(fullApp).post("/api/ai/assist").send({ action: "hooks", text: "x" });
      expect(res.status).toBe(429);
      expect(res.body.error.message).toContain("busy");
    });
  });

  describe("reading data", () => {
    it("lists accounts without exposing tokens", async () => {
      const res = await request(app).get("/api/accounts");
      expect(res.status).toBe(200);
      expect(res.body.accounts[0]).toMatchObject({ id: accountId, memberId: "abc123", tokenExpired: false });
      expect(JSON.stringify(res.body)).not.toMatch(/token_encrypted|accessToken|v1:/);
    });

    it("returns a post with its attempt history", async () => {
      const post = await insertDuePost("h");
      await posts.claimNextDue();
      await posts.recordAttempt({ postId: post.id, attemptNumber: 1, startedAt: new Date(), outcome: "retry", httpStatus: 503, errorMessage: "busy" });
      const res = await request(app).get(`/api/posts/${post.id}`);
      expect(res.status).toBe(200);
      expect(res.body.attempts).toEqual([expect.objectContaining({ attemptNumber: 1, outcome: "retry", httpStatus: 503 })]);
    });

    it("404s for a missing post and 400s for a bad id", async () => {
      expect((await request(app).get("/api/posts/12345")).status).toBe(404);
      expect((await request(app).get("/api/posts/abc")).status).toBe(400);
    });
  });

  describe("LinkedIn OAuth", () => {
    it("redirects to LinkedIn with a one-time state", async () => {
      const res = await request(app).get("/auth/linkedin");
      expect(res.status).toBe(302);
      const location = new URL(res.headers.location);
      expect(location.origin).toBe("https://www.linkedin.com");
      expect(location.searchParams.get("scope")).toBe("openid profile w_member_social");
      const { rows } = await pool.query(`SELECT state FROM oauth_states`);
      expect(rows[0].state).toBe(location.searchParams.get("state"));
    });

    it("stores the token encrypted after the callback", async () => {
      const start = await request(app).get("/auth/linkedin");
      const state = new URL(start.headers.location).searchParams.get("state")!;
      const res = await request(app).get(`/auth/linkedin/callback?code=abc&state=${state}`);

      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^\/\?connected=\d+$/);
      const { rows } = await pool.query(`SELECT * FROM linkedin_accounts WHERE linkedin_member_id = 'member-42'`);
      expect(rows[0].display_name).toBe("Ada Lovelace");
      expect(rows[0].access_token_encrypted).not.toContain("real-access-token");
      expect(cipher.decrypt(rows[0].access_token_encrypted)).toBe("real-access-token");
    });

    it("rejects an unknown or reused state", async () => {
      const start = await request(app).get("/auth/linkedin");
      const state = new URL(start.headers.location).searchParams.get("state")!;
      await request(app).get(`/auth/linkedin/callback?code=abc&state=${state}`);
      const reused = await request(app).get(`/auth/linkedin/callback?code=abc&state=${state}`);
      expect(reused.headers.location).toContain("oauth_error");
      const forged = await request(app).get(`/auth/linkedin/callback?code=abc&state=forged`);
      expect(forged.headers.location).toContain("oauth_error");
    });

    it("handles the user cancelling on LinkedIn", async () => {
      const res = await request(app).get(`/auth/linkedin/callback?error=user_cancelled_login&error_description=The+user+cancelled`);
      expect(res.headers.location).toContain("oauth_error=The+user+cancelled");
    });
  });
});
