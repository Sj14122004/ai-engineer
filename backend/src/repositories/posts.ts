import type { Queryable } from "./types";

export const POST_STATUSES = ["scheduled", "processing", "published", "failed"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export interface Post {
  id: number;
  accountId: number;
  content: string;
  scheduledAt: Date;
  status: PostStatus;
  idempotencyKey: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  lockedAt: Date | null;
  linkedinPostUrn: string | null;
  publishedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PostAttempt {
  attemptNumber: number;
  startedAt: Date;
  finishedAt: Date;
  outcome: "published" | "retry" | "failed";
  httpStatus: number | null;
  errorMessage: string | null;
}

function toPost(row: any): Post {
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    content: row.content,
    scheduledAt: row.scheduled_at,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    lockedAt: row.locked_at,
    linkedinPostUrn: row.linkedin_post_urn,
    publishedAt: row.published_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The status changes the worker makes. Each one only applies to a post it holds ("processing"). */
export interface PostStateStore {
  markPublished(id: number, postUrn: string | null): Promise<boolean>;
  scheduleRetry(id: number, nextAttemptAt: Date, error: string): Promise<boolean>;
  markFailed(id: number, error: string): Promise<boolean>;
  recordAttempt(input: {
    postId: number;
    attemptNumber: number;
    startedAt: Date;
    outcome: PostAttempt["outcome"];
    httpStatus?: number;
    errorMessage?: string;
  }): Promise<void>;
}

export class PostRepository implements PostStateStore {
  constructor(private readonly db: Queryable) {}

  /**
   * Inserts the post unless one with the same idempotency key exists.
   * `created: false` means the existing post was returned instead.
   */
  async create(input: {
    accountId: number;
    content: string;
    scheduledAt: Date;
    idempotencyKey: string;
    maxAttempts: number;
  }): Promise<{ post: Post; created: boolean }> {
    const inserted = await this.db.query(
      `INSERT INTO scheduled_posts
         (account_id, content, scheduled_at, idempotency_key, max_attempts, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $3)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [input.accountId, input.content, input.scheduledAt, input.idempotencyKey, input.maxAttempts],
    );
    if (inserted.rows[0]) return { post: toPost(inserted.rows[0]), created: true };

    const existing = await this.db.query(
      `SELECT * FROM scheduled_posts WHERE idempotency_key = $1`,
      [input.idempotencyKey],
    );
    return { post: toPost(existing.rows[0]), created: false };
  }

  async list(): Promise<Post[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM scheduled_posts ORDER BY scheduled_at DESC, id DESC LIMIT 200`,
    );
    return rows.map(toPost);
  }

  async findById(id: number): Promise<Post | null> {
    const { rows } = await this.db.query(`SELECT * FROM scheduled_posts WHERE id = $1`, [id]);
    return rows[0] ? toPost(rows[0]) : null;
  }

  async listAttempts(postId: number): Promise<PostAttempt[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM post_attempts WHERE post_id = $1 ORDER BY attempt_number`,
      [postId],
    );
    return rows.map((r) => ({
      attemptNumber: r.attempt_number,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      outcome: r.outcome,
      httpStatus: r.http_status,
      errorMessage: r.error_message,
    }));
  }

  /**
   * Atomically takes one due post: scheduled -> processing, attempts + 1.
   * FOR UPDATE SKIP LOCKED means two workers can never claim the same post.
   */
  async claimNextDue(): Promise<Post | null> {
    const { rows } = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'processing', locked_at = now(), attempts = attempts + 1, updated_at = now()
        WHERE id = (
                SELECT id FROM scheduled_posts
                 WHERE status = 'scheduled' AND next_attempt_at <= now()
                 ORDER BY next_attempt_at, id
                 FOR UPDATE SKIP LOCKED
                 LIMIT 1
              )
          AND status = 'scheduled'
        RETURNING *`,
    );
    return rows[0] ? toPost(rows[0]) : null;
  }

  async markPublished(id: number, postUrn: string | null): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'published', linkedin_post_urn = $2, published_at = now(),
              locked_at = NULL, last_error = NULL, updated_at = now()
        WHERE id = $1 AND status = 'processing'`,
      [id, postUrn],
    );
    return res.rowCount === 1;
  }

  async scheduleRetry(id: number, nextAttemptAt: Date, error: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'scheduled', next_attempt_at = $2, last_error = $3,
              locked_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'processing'`,
      [id, nextAttemptAt, error],
    );
    return res.rowCount === 1;
  }

  async markFailed(id: number, error: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'failed', last_error = $2, locked_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'processing'`,
      [id, error],
    );
    return res.rowCount === 1;
  }

  async recordAttempt(input: {
    postId: number;
    attemptNumber: number;
    startedAt: Date;
    outcome: PostAttempt["outcome"];
    httpStatus?: number;
    errorMessage?: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO post_attempts (post_id, attempt_number, started_at, outcome, http_status, error_message)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (post_id, attempt_number) DO NOTHING`,
      [
        input.postId,
        input.attemptNumber,
        input.startedAt,
        input.outcome,
        input.httpStatus ?? null,
        input.errorMessage ?? null,
      ],
    );
  }

  /**
   * Posts left in "processing" (e.g. the worker crashed mid-publish).
   * LinkedIn may already have the post, so these are failed, never retried.
   */
  async failStuck(olderThanMs: number, message: string): Promise<Post[]> {
    const { rows } = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'failed', last_error = $2, locked_at = NULL, updated_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - make_interval(secs => $1::double precision / 1000)
        RETURNING *`,
      [olderThanMs, message],
    );
    return rows.map(toPost);
  }
}
