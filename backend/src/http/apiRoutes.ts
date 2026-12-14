import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { AI_ACTIONS, AiError, type WritingAssistant } from "../ai/writer";
import type { LinkedInPublisher } from "../linkedin/client";
import { LinkedInApiError } from "../linkedin/errors";
import { MAX_PHOTOS, MAX_VIDEO_BYTES, checkMediaSet, detectMedia } from "../media/mediaFile";
import type { Account, AccountRepository } from "../repositories/accounts";
import type { TokenCipher } from "../security/tokenCipher";
import type { NewMedia, Post, PostRepository } from "../repositories/posts";
import { HttpError } from "./errors";

const CLOCK_SKEW_MS = 60_000;

const contentField = z
  .string()
  .trim()
  .min(1, "Post content is required")
  .max(3000, "LinkedIn allows at most 3000 characters");
const scheduledAtField = z.iso.datetime({
  offset: true,
  message: "scheduledAt must be an ISO date-time, e.g. 2026-12-20T09:30:00Z",
});

const createPostSchema = z.object({
  // coerce: multipart form fields arrive as strings
  accountId: z.coerce.number().int().positive(),
  content: contentField,
  scheduledAt: scheduledAtField,
});

const updatePostSchema = z.object({
  content: contentField,
  scheduledAt: scheduledAtField,
  // "true" removes the post's photos/video (when no new files are sent).
  removeMedia: z.enum(["true", "false"]).optional(),
});

const aiSchema = z.object({
  action: z.enum(AI_ACTIONS),
  text: z.string().trim().min(1, "Write a draft first").max(3000, "LinkedIn allows at most 3000 characters"),
});

function postUrl(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

export function toPostJson(post: Post) {
  return {
    id: post.id,
    accountId: post.accountId,
    content: post.content,
    scheduledAt: post.scheduledAt,
    status: post.status,
    attempts: post.attempts,
    maxAttempts: post.maxAttempts,
    nextAttemptAt: post.status === "scheduled" ? post.nextAttemptAt : null,
    linkedinPostUrn: post.linkedinPostUrn,
    publishedAt: post.publishedAt,
    lastError: post.lastError,
    outcomeUnknown: post.outcomeUnknown,
    media: post.media ?? [],
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
  };
}

function toAccountJson(account: Account) {
  return {
    id: account.id,
    memberId: account.memberId,
    displayName: account.displayName,
    scopes: account.scopes,
    tokenExpiresAt: account.tokenExpiresAt,
    tokenExpired: account.tokenExpiresAt.getTime() <= Date.now(),
    connectedAt: account.createdAt,
  };
}

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "invalid_id", "Id must be a positive integer");
  return id;
}

/** Accepts up to 20 files in the "media" field of a multipart form. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_BYTES, files: MAX_PHOTOS, fields: 10 },
});

const acceptMedia: RequestHandler = (req, res, next) => {
  upload.array("media", MAX_PHOTOS)(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next(new HttpError(413, "file_too_large", "File is too large. Photos can be up to 8 MB and videos up to 50 MB."));
    }
    if (err instanceof multer.MulterError && (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE")) {
      return next(new HttpError(400, "too_many_files", `A post can have at most ${MAX_PHOTOS} photos.`));
    }
    const message = err instanceof Error ? err.message : "Upload failed";
    next(new HttpError(400, "invalid_upload", message));
  });
};

/** Checks each file by its bytes, then the set (one video, or up to 20 photos). */
function readMedia(files: unknown): NewMedia[] {
  const list = Array.isArray(files) ? (files as Express.Multer.File[]) : [];
  const media = list.map((file) => {
    const detected = detectMedia(file.buffer);
    if (!detected) {
      throw new HttpError(400, "unsupported_media", "Use JPG, PNG or GIF photos, or an MP4 video.", {
        media: [`${file.originalname || "file"}: unsupported file type`],
      });
    }
    const fileName = (file.originalname || "upload").replace(/[\\/]/g, "_").slice(0, 200);
    return { ...detected, fileName, data: file.buffer };
  });
  const problem = checkMediaSet(media.map((m) => ({ mediaType: m.mediaType, size: m.data.length })));
  if (problem) {
    const tooBig = problem.includes("large") || problem.includes("50 MB");
    throw new HttpError(tooBig ? 413 : 400, tooBig ? "file_too_large" : "invalid_media_set", problem);
  }
  return media;
}

function checkFuture(when: Date) {
  if (when.getTime() < Date.now() - CLOCK_SKEW_MS) {
    throw new HttpError(400, "validation_error", "scheduledAt must be in the future", {
      scheduledAt: ["must be in the future"],
    });
  }
}

function checkTokenOutlives(account: Account, when: Date) {
  if (account.tokenExpiresAt.getTime() <= when.getTime()) {
    throw new HttpError(
      400,
      "token_expires_first",
      "The LinkedIn token expires before the scheduled time. Reconnect the account or pick an earlier time.",
    );
  }
}

export function apiRoutes(deps: {
  accounts: AccountRepository;
  posts: PostRepository;
  cipher: Pick<TokenCipher, "decrypt">;
  maxAttempts: number;
  linkedin?: Pick<LinkedInPublisher, "getPostStats">;
  writer?: WritingAssistant | null;
}): Router {
  const router = Router();

  router.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  router.get("/api/accounts", async (_req, res) => {
    const accounts = await deps.accounts.list();
    res.json({ accounts: accounts.map(toAccountJson) });
  });

  router.post("/api/posts", acceptMedia, async (req, res) => {
    const parsed = createPostSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "validation_error", "Invalid post", z.flattenError(parsed.error).fieldErrors);
    }
    const { accountId, content, scheduledAt } = parsed.data;
    const when = new Date(scheduledAt);
    checkFuture(when);

    const media = readMedia(req.files);

    const account = await deps.accounts.findById(accountId);
    if (!account) throw new HttpError(404, "account_not_found", "LinkedIn account not found");
    checkTokenOutlives(account, when);

    // Duplicate protection on the way in: the same form submitted twice
    // (same key, or same account + time + text) returns the existing post.
    const headerKey = req.get("Idempotency-Key")?.trim();
    if (headerKey !== undefined && (headerKey.length === 0 || headerKey.length > 200)) {
      throw new HttpError(400, "invalid_idempotency_key", "Idempotency-Key must be 1-200 characters");
    }
    const fileHash = media.length
      ? media.map((m) => createHash("sha256").update(m.data).digest("hex")).join(",")
      : "none";
    const idempotencyKey =
      headerKey ??
      "auto:" +
        createHash("sha256").update(`${accountId}|${when.toISOString()}|${content}|${fileHash}`).digest("hex");

    const { post, created } = await deps.posts.create({
      accountId,
      content,
      scheduledAt: when,
      idempotencyKey,
      maxAttempts: deps.maxAttempts,
      media,
    });

    if (!created) {
      const samePost =
        post.accountId === accountId &&
        post.content === content &&
        post.scheduledAt.getTime() === when.getTime() &&
        (post.media ?? []).map((m) => m.sizeBytes).join(",") === media.map((m) => m.data.length).join(",");
      if (!samePost) {
        throw new HttpError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different post");
      }
      res.status(200).json({ post: toPostJson(post), duplicate: true });
      return;
    }
    res.status(201).json({ post: toPostJson(post), duplicate: false });
  });

  // "Try again" on a failed post.
  router.post("/api/posts/:id/retry", async (req, res) => {
    const id = parseId(req.params.id);
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    if (post.status !== "failed" || post.linkedinPostUrn) {
      throw new HttpError(409, "not_failed", "Only failed posts can be tried again.");
    }
    if (post.outcomeUnknown && req.body?.confirmOutcomeUnknown !== true) {
      throw new HttpError(
        409,
        "outcome_unknown",
        "LinkedIn may already have published this post. Check your LinkedIn feed before trying again.",
      );
    }
    const account = await deps.accounts.findById(post.accountId);
    if (!account) throw new HttpError(400, "account_not_found", "The LinkedIn account for this post is no longer connected.");
    if (account.tokenExpiresAt.getTime() <= Date.now()) {
      throw new HttpError(400, "token_expired", "The LinkedIn connection has expired. Reconnect LinkedIn, then try again.");
    }

    const updated = await deps.posts.retryFailed(id, deps.maxAttempts);
    if (!updated) throw new HttpError(409, "not_failed", "Only failed posts can be tried again.");
    res.json({ post: toPostJson(updated) });
  });

  // Edit a scheduled post, or reschedule a cancelled one (multipart, like create).
  router.patch("/api/posts/:id", acceptMedia, async (req, res) => {
    const id = parseId(req.params.id);
    const parsed = updatePostSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "validation_error", "Invalid post", z.flattenError(parsed.error).fieldErrors);
    }
    const when = new Date(parsed.data.scheduledAt);
    checkFuture(when);
    const newFiles = readMedia(req.files);

    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    if (post.status !== "scheduled" && post.status !== "cancelled") {
      throw new HttpError(409, "not_editable", "Only scheduled or cancelled posts can be edited.");
    }
    const account = await deps.accounts.findById(post.accountId);
    if (!account) throw new HttpError(400, "account_not_found", "The LinkedIn account for this post is no longer connected.");
    checkTokenOutlives(account, when);

    // New files replace the old ones; removeMedia=true drops them; otherwise they stay.
    const media = newFiles.length > 0 ? newFiles : parsed.data.removeMedia === "true" ? [] : undefined;
    const updated = await deps.posts.update(id, {
      content: parsed.data.content,
      scheduledAt: when,
      maxAttempts: deps.maxAttempts,
      media,
    });
    if (!updated) {
      throw new HttpError(409, "not_editable", "This post is being published right now, so it can't be edited.");
    }
    res.json({ post: toPostJson(updated) });
  });

  // Cancel a scheduled post (it stays in the list and can be rescheduled).
  router.post("/api/posts/:id/cancel", async (req, res) => {
    const id = parseId(req.params.id);
    const cancelled = await deps.posts.cancel(id);
    if (cancelled) {
      res.json({ post: toPostJson(cancelled) });
      return;
    }
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    throw new HttpError(409, "not_scheduled", "Only scheduled posts can be cancelled.");
  });

  // Delete a scheduled, cancelled or failed post.
  router.delete("/api/posts/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (await deps.posts.deletePost(id)) {
      res.status(204).end();
      return;
    }
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    throw new HttpError(409, "not_deletable", "Posts that are publishing or already published can't be deleted here.");
  });

  // Likes, comments and shares of a published post.
  router.get("/api/posts/:id/stats", async (req, res) => {
    const id = parseId(req.params.id);
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    if (post.status !== "published" || !post.linkedinPostUrn) {
      throw new HttpError(409, "not_published", "Stats are only available for published posts.");
    }
    const url = postUrl(post.linkedinPostUrn);
    const unavailable = (reason: string) => res.json({ available: false, reason, url });

    const account = await deps.accounts.findWithToken(post.accountId);
    if (!account || !deps.linkedin) return unavailable("The LinkedIn account for this post is no longer connected.");
    if (account.tokenExpiresAt.getTime() <= Date.now()) {
      return unavailable("The LinkedIn connection has expired. Reconnect LinkedIn to see stats.");
    }
    let accessToken: string;
    try {
      accessToken = deps.cipher.decrypt(account.accessTokenEncrypted);
    } catch {
      return unavailable("The stored LinkedIn token could not be read. Reconnect LinkedIn.");
    }

    try {
      const stats = await deps.linkedin.getPostStats({ accessToken, postUrn: post.linkedinPostUrn });
      res.json({ available: true, stats, url });
    } catch (err) {
      if (err instanceof LinkedInApiError && (err.status === 403 || err.status === 401)) {
        // Reading engagement needs r_member_social, which LinkedIn only grants to approved apps.
        return unavailable("LinkedIn doesn't let this app read likes and comments yet. Open the post on LinkedIn to see them.");
      }
      throw new HttpError(502, "linkedin_error", "Couldn't load stats from LinkedIn. Try again in a minute.");
    }
  });

  // Whether "Write with AI" is set up on this server.
  router.get("/api/ai/status", (_req, res) => {
    res.json({ configured: Boolean(deps.writer) });
  });

  router.post("/api/ai/assist", async (req, res) => {
    if (!deps.writer) {
      throw new HttpError(
        503,
        "ai_not_configured",
        "AI writing isn't set up yet: no API key has been added. Add ANTHROPIC_API_KEY to the server's environment variables, then restart it.",
      );
    }
    const parsed = aiSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "validation_error", "Invalid request", z.flattenError(parsed.error).fieldErrors);
    }
    try {
      const suggestions = await deps.writer.suggest(parsed.data.action, parsed.data.text);
      res.json({ suggestions });
    } catch (err) {
      if (err instanceof AiError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  });

  // Clear all failed posts: DELETE /api/posts?status=failed
  router.delete("/api/posts", async (req, res) => {
    if (req.query.status !== "failed") {
      throw new HttpError(400, "invalid_filter", "Add ?status=failed. Only failed posts can be cleared.");
    }
    const deleted = await deps.posts.deleteAllFailed();
    res.json({ deleted });
  });

  router.get("/api/posts", async (_req, res) => {
    const posts = await deps.posts.list();
    res.json({ posts: posts.map(toPostJson) });
  });

  router.get("/api/posts/:id", async (req, res) => {
    const id = parseId(req.params.id);
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    const attempts = await deps.posts.listAttempts(id);
    res.json({ post: toPostJson(post), attempts });
  });

  return router;
}
