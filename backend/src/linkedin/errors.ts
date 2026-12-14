/**
 * How the worker should react to a failed publish attempt.
 *
 * - retryable: LinkedIn definitely did NOT create the post (e.g. 429, 503,
 *   or the connection was never made). Safe to try again later.
 * - permanent: retrying will not help (e.g. 400 bad content, 401 expired token).
 * - ambiguous: the request may have reached LinkedIn and created the post
 *   (e.g. timeout while waiting for the response, 504). Retrying could post
 *   twice, so the worker marks these failed instead of retrying.
 */
export type FailureKind = "retryable" | "permanent" | "ambiguous";

export class LinkedInApiError extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LinkedInApiError";
  }
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503]);
const AMBIGUOUS_STATUSES = new Set([504]);

export function classifyStatus(status: number): FailureKind {
  if (RETRYABLE_STATUSES.has(status)) return "retryable";
  if (AMBIGUOUS_STATUSES.has(status)) return "ambiguous";
  return "permanent";
}

// Network errors where the request never left this machine.
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function classifyNetworkError(err: unknown): LinkedInApiError {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return new LinkedInApiError("Timed out waiting for LinkedIn's response", "ambiguous");
  }
  const code = e?.cause?.code;
  if (code && NOT_SENT_CODES.has(code)) {
    return new LinkedInApiError(`Could not reach LinkedIn (${code})`, "retryable");
  }
  return new LinkedInApiError(
    `Connection to LinkedIn failed mid-request (${code ?? e?.message ?? "unknown error"})`,
    "ambiguous",
  );
}

/** Retry-After can be seconds or an HTTP date. Returns milliseconds, or undefined. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}
