import type { MediaType } from "../media/mediaFile";
import { withTransaction, type Queryable, type TxPool } from "./types";

export const POST_STATUSES = ["scheduled", "processing", "published", "failed", "cancelled"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

/** Details of an attached photo/video (never the file itself). */
export interface MediaInfo {
  mediaType: MediaType;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
}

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
  /** Failed in a way where LinkedIn may still have published it. */
  outcomeUnknown: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** Filled by create/list/findById, in display order. The worker reads the files through MediaRepository. */
  media?: MediaInfo[];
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
    outcomeUnknown: row.outcome_unknown === true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    media: Array.isArray(row.media) ? row.media : [],
  };
}

/** Adds a `media` JSON array (details only, never the file bytes) to a query over `p`. */
const WITH_MEDIA = `LEFT JOIN LATERAL (
  SELECT json_agg(json_build_object(
           'mediaType', pm.media_type, 'mimeType', pm.mime_type,
           'fileName', pm.file_name, 'sizeBytes', pm.size_bytes) ORDER BY pm.position) AS media
    FROM post_media pm WHERE pm.post_id = p.id) mm ON true`;

async function insertMedia(db: Queryable, postId: number, media: NewMedia[]): Promise<void> {
  for (const [position, m] of media.entries()) {
    await db.query(
      `INSERT INTO post_media (post_id, position, media_type, mime_type, file_name, size_bytes, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [postId, position, m.mediaType, m.mimeType, m.fileName, m.data.length, m.data],
    );
  }
}

export interface NewMedia {
  mediaType: MediaType;
  mimeType: string;
  fileName: string;
  data: Buffer;
}

/** The status changes the worker makes. Each one only applies to a post it holds ("processing"). */
export interface PostStateStore {
  markPublished(id: number, postUrn: string | null): Promise<boolean>;
  scheduleRetry(id: number, nextAttemptAt: Date, error: string): Promise<boolean>;
  markFailed(id: number, error: string, outcomeUnknown?: boolean): Promise<boolean>;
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
  constructor(private readonly db: TxPool) {}

  /**
   * Inserts the post (and its files) unless one with the same idempotency key
   * exists. `created: false` means the existing post was returned instead.
   */
  async create(input: {
    accountId: number;
    content: string;
    scheduledAt: Date;
    idempotencyKey: string;
    maxAttempts: number;
    media?: NewMedia[];
  }): Promise<{ post: Post; created: boolean }> {
    // One transaction, so a post is never saved without its files (or the reverse).
    const newId = await withTransaction(this.db, async (db) => {
      const { rows } = await db.query(
        `INSERT INTO scheduled_posts
           (account_id, content, scheduled_at, idempotency_key, max_attempts, next_attempt_at)
         VALUES ($1, $2, $3, $4, $5, $3)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [input.accountId, input.content, input.scheduledAt, input.idempotencyKey, input.maxAttempts],
      );
      if (!rows[0]) return null;
      const id = Number(rows[0].id);
      await insertMedia(db, id, input.media ?? []);
      return id;
    });
    if (newId !== null) return { post: (await this.findById(newId))!, created: true };

    const existing = await this.db.query(
      `SELECT p.*, mm.media FROM scheduled_posts p ${WITH_MEDIA} WHERE p.idempotency_key = $1`,
      [input.idempotencyKey],
    );
    return { post: toPost(existing.rows[0]), created: false };
  }

  /**
   * Edits a scheduled (or cancelled) post. A cancelled post goes back in the
   * queue. `media`: undefined keeps the files, an array replaces them ([] removes them).
   * Null when the post isn't editable any more (e.g. the worker just picked it up).
   */
  async update(
    id: number,
    input: { content: string; scheduledAt: Date; maxAttempts: number; media?: NewMedia[] },
  ): Promise<Post | null> {
    const ok = await withTransaction(this.db, async (db) => {
      const res = await db.query(
        `UPDATE scheduled_posts
            SET content = $2, scheduled_at = $3, next_attempt_at = $3, status = 'scheduled',
                max_attempts = attempts + $4, last_error = NULL, locked_at = NULL, updated_at = now()
          WHERE id = $1 AND status IN ('scheduled', 'cancelled')`,
        [id, input.content, input.scheduledAt, input.maxAttempts],
      );
      if (res.rowCount !== 1) return false;
      if (input.media) {
        await db.query(`DELETE FROM post_media WHERE post_id = $1`, [id]);
        await insertMedia(db, id, input.media);
      }
      return true;
    });
    return ok ? this.findById(id) : null;
  }

  /** Stops a scheduled post from being published. It stays in the list and can be rescheduled. */
  async cancel(id: number): Promise<Post | null> {
    const res = await this.db.query(
      `UPDATE scheduled_posts SET status = 'cancelled', locked_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'scheduled'`,
      [id],
    );
    return res.rowCount === 1 ? this.findById(id) : null;
  }

  async list(): Promise<Post[]> {
    const { rows } = await this.db.query(
      `SELECT p.*, mm.media FROM scheduled_posts p ${WITH_MEDIA}
        ORDER BY p.scheduled_at DESC, p.id DESC LIMIT 200`,
    );
    return rows.map(toPost);
  }

  async findById(id: number): Promise<Post | null> {
    const { rows } = await this.db.query(
      `SELECT p.*, mm.media FROM scheduled_posts p ${WITH_MEDIA} WHERE p.id = $1`,
      [id],
    );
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

  async markFailed(id: number, error: string, outcomeUnknown = false): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE scheduled_posts
          SET status = 'failed', last_error = $2, outcome_unknown = $3, locked_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'processing'`,
      [id, error, outcomeUnknown],
    );
    return res.rowCount === 1;
  }

  /**
   * Deletes a scheduled, cancelled or failed post (its files and attempt
   * history go with it). Never one being published or already published.
   */
  async deletePost(id: number): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM scheduled_posts WHERE id = $1 AND status IN ('scheduled', 'cancelled', 'failed')`,
      [id],
    );
    return res.rowCount === 1;
  }

  /** Deletes every failed post. Returns how many were removed. */
  async deleteAllFailed(): Promise<number> {
    const res = await this.db.query(`DELETE FROM scheduled_posts WHERE status = 'failed'`);
    return res.rowCount ?? 0;
  }

  /**
   * "Try again": puts a failed post back in the queue to publish now.
   * Attempt numbers keep counting (the history stays intact) and it gets a
   * fresh set of `extraAttempts`. Never touches a post LinkedIn confirmed.
   */
  async retryFailed(id: number, extraAttempts: number): Promise<Post | null> {
    const { rows } = await this.db.query(
      `WITH u AS (
         UPDATE scheduled_posts
            SET status = 'scheduled', next_attempt_at = now(), max_attempts = attempts + $2,
                last_error = NULL, outcome_unknown = false, locked_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'failed' AND linkedin_post_urn IS NULL
          RETURNING *
       )
       SELECT id FROM u`,
      [id, extraAttempts],
    );
    return rows[0] ? this.findById(id) : null;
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
          SET status = 'failed', last_error = $2, outcome_unknown = true, locked_at = NULL, updated_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - make_interval(secs => $1::double precision / 1000)
        RETURNING *`,
      [olderThanMs, message],
    );
    return rows.map(toPost);
  }
}
