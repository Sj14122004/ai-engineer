import pino from "pino";
import { vi } from "vitest";
import type { AccountWithToken } from "../src/repositories/accounts";
import type { Post } from "../src/repositories/posts";

export const silentLogger = pino({ level: "silent" });

export const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

export function makePost(overrides: Partial<Post> = {}): Post {
  const now = new Date("2026-12-14T10:00:00Z");
  return {
    id: 1,
    accountId: 10,
    content: "Hello LinkedIn",
    scheduledAt: now,
    status: "processing",
    idempotencyKey: "key-1",
    attempts: 1,
    maxAttempts: 5,
    nextAttemptAt: now,
    lockedAt: now,
    linkedinPostUrn: null,
    publishedAt: null,
    lastError: null,
    outcomeUnknown: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeAccount(overrides: Partial<AccountWithToken> = {}): AccountWithToken {
  return {
    id: 10,
    memberId: "abc123",
    displayName: "Test User",
    tokenExpiresAt: new Date("2027-02-01T00:00:00Z"),
    scopes: "openid profile w_member_social",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    accessTokenEncrypted: "encrypted-token",
    ...overrides,
  };
}

export function fakePostStore() {
  return {
    markPublished: vi.fn(async () => true),
    scheduleRetry: vi.fn(async () => true),
    markFailed: vi.fn(async () => true),
    recordAttempt: vi.fn(async () => {}),
  };
}
