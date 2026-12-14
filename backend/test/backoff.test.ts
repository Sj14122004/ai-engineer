import { describe, expect, it } from "vitest";
import { retryDelayMs } from "../src/worker/backoff";

const policy = { baseDelayMs: 60_000, maxDelayMs: 3_600_000 };

describe("retryDelayMs", () => {
  it("doubles the delay after each attempt", () => {
    expect([1, 2, 3, 4].map((a) => retryDelayMs(a, policy))).toEqual([60_000, 120_000, 240_000, 480_000]);
  });

  it("never exceeds the maximum delay", () => {
    expect(retryDelayMs(20, policy)).toBe(3_600_000);
  });

  it("waits at least as long as LinkedIn's Retry-After", () => {
    expect(retryDelayMs(1, policy, 300_000)).toBe(300_000);
    expect(retryDelayMs(3, policy, 1_000)).toBe(240_000);
  });
});
