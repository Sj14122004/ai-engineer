export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Exponential backoff: base, 2x base, 4x base, ... capped at maxDelayMs.
 * With the defaults (1 min base) retries happen after 1, 2, 4, 8 minutes.
 * If LinkedIn sent Retry-After, we never retry sooner than it asked.
 */
export function retryDelayMs(attempt: number, policy: RetryPolicy, retryAfterMs?: number): number {
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const delay = Math.min(exponential, policy.maxDelayMs);
  return retryAfterMs !== undefined ? Math.max(delay, retryAfterMs) : delay;
}
