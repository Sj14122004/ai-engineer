import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { MAX_VIDEO_BYTES, detectMedia, maxBytesFor } from "../media/mediaFile";
import type { Account, AccountRepository } from "../repositories/accounts";
import type { NewMedia, Post, PostRepository } from "../repositories/posts";
import { HttpError } from "./errors";

const CLOCK_SKEW_MS = 60_000;

const createPostSchema = z.object({
  // coerce: multipart form fields arrive as strings
  accountId: z.coerce.number().int().positive(),
  content: z.string().trim().min(1, "Post content is required").max(3000, "LinkedIn allows at most 3000 characters"),
  scheduledAt: z.iso.datetime({ offset: true, message: "scheduledAt must be an ISO date-time, e.g. 2026-12-20T09:30:00Z" }),
});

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
    media: post.media ?? null,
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

/** Accepts one optional file in the "media" field of a multipart form. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_BYTES, files: 1, fields: 10 },
});

const acceptMedia: RequestHandler = (req, res, next) => {
  upload.single("media")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next(new HttpError(413, "file_too_large", "File is too large. Photos can be up to 8 MB and videos up to 50 MB."));
    }
    const message = err instanceof Error ? err.message : "Upload failed";
    next(new HttpError(400, "invalid_upload", message));
  });
};

function readMedia(file: Express.Multer.File | undefined): NewMedia | null {
  if (!file) return null;
  const detected = detectMedia(file.buffer);
  if (!detected) {
    throw new HttpError(400, "unsupported_media", "Use a JPG, PNG or GIF photo, or an MP4 video.", {
      media: ["unsupported file type"],
    });
  }
  if (file.buffer.length > maxBytesFor(detected.mediaType)) {
    throw new HttpError(413, "file_too_large", "File is too large. Photos can be up to 8 MB and videos up to 50 MB.");
  }
  const fileName = (file.originalname || "upload").replace(/[\\/]/g, "_").slice(0, 200);
  return { ...detected, fileName, data: file.buffer };
}

export function apiRoutes(deps: {
  accounts: AccountRepository;
  posts: PostRepository;
  maxAttempts: number;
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
    if (when.getTime() < Date.now() - CLOCK_SKEW_MS) {
      throw new HttpError(400, "validation_error", "scheduledAt must be in the future", {
        scheduledAt: ["must be in the future"],
      });
    }

    const media = readMedia(req.file);

    const account = await deps.accounts.findById(accountId);
    if (!account) throw new HttpError(404, "account_not_found", "LinkedIn account not found");
    if (account.tokenExpiresAt.getTime() <= when.getTime()) {
      throw new HttpError(
        400,
        "token_expires_first",
        "The LinkedIn token expires before the scheduled time. Reconnect the account or pick an earlier time.",
      );
    }

    // Duplicate protection on the way in: the same form submitted twice
    // (same key, or same account + time + text) returns the existing post.
    const headerKey = req.get("Idempotency-Key")?.trim();
    if (headerKey !== undefined && (headerKey.length === 0 || headerKey.length > 200)) {
      throw new HttpError(400, "invalid_idempotency_key", "Idempotency-Key must be 1-200 characters");
    }
    const fileHash = media ? createHash("sha256").update(media.data).digest("hex") : "none";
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
        (post.media?.sizeBytes ?? null) === (media?.data.length ?? null);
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

  // Delete one failed post.
  router.delete("/api/posts/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (await deps.posts.deleteFailed(id)) {
      res.status(204).end();
      return;
    }
    const post = await deps.posts.findById(id);
    if (!post) throw new HttpError(404, "post_not_found", "Post not found");
    throw new HttpError(409, "not_failed", "Only failed posts can be deleted.");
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
