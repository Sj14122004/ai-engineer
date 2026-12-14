import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { Account, AccountRepository } from "../repositories/accounts";
import type { Post, PostRepository } from "../repositories/posts";
import { HttpError } from "./errors";

const CLOCK_SKEW_MS = 60_000;

const createPostSchema = z.object({
  accountId: z.number().int().positive(),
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

  router.post("/api/posts", async (req, res) => {
    const parsed = createPostSchema.safeParse(req.body);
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
    const idempotencyKey =
      headerKey ??
      "auto:" + createHash("sha256").update(`${accountId}|${when.toISOString()}|${content}`).digest("hex");

    const { post, created } = await deps.posts.create({
      accountId,
      content,
      scheduledAt: when,
      idempotencyKey,
      maxAttempts: deps.maxAttempts,
    });

    if (!created) {
      const samePost =
        post.accountId === accountId && post.content === content && post.scheduledAt.getTime() === when.getTime();
      if (!samePost) {
        throw new HttpError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different post");
      }
      res.status(200).json({ post: toPostJson(post), duplicate: true });
      return;
    }
    res.status(201).json({ post: toPostJson(post), duplicate: false });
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
