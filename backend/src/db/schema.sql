-- LinkedIn Post Scheduler: database schema (PostgreSQL)
-- Safe to run more than once.

-- A connected LinkedIn member. The access token is stored encrypted (AES-256-GCM).
CREATE TABLE IF NOT EXISTS linkedin_accounts (
  id                      BIGSERIAL PRIMARY KEY,
  linkedin_member_id      TEXT        NOT NULL UNIQUE,  -- "sub" from LinkedIn userinfo
  display_name            TEXT,
  access_token_encrypted  TEXT        NOT NULL,         -- "v1:<iv>:<tag>:<ciphertext>" (base64)
  token_expires_at        TIMESTAMPTZ NOT NULL,
  scopes                  TEXT        NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One-time OAuth "state" values (CSRF protection). Deleted when used.
CREATE TABLE IF NOT EXISTS oauth_states (
  state       TEXT        PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The posts to publish. This table is also the worker's job queue.
CREATE TABLE IF NOT EXISTS scheduled_posts (
  id                 BIGSERIAL PRIMARY KEY,
  account_id         BIGINT      NOT NULL REFERENCES linkedin_accounts(id) ON DELETE CASCADE,
  content            TEXT        NOT NULL CHECK (char_length(content) BETWEEN 1 AND 3000),
  scheduled_at       TIMESTAMPTZ NOT NULL,
  status             TEXT        NOT NULL DEFAULT 'scheduled'
                     CHECK (status IN ('scheduled', 'processing', 'published', 'failed')),
  -- Same key = same post. Stops a double-submitted form from creating two posts.
  idempotency_key    TEXT        NOT NULL UNIQUE,
  attempts           INTEGER     NOT NULL DEFAULT 0,
  max_attempts       INTEGER     NOT NULL DEFAULT 5,
  next_attempt_at    TIMESTAMPTZ NOT NULL,   -- when the worker may pick it up next
  locked_at          TIMESTAMPTZ,            -- set while status = 'processing'
  linkedin_post_urn  TEXT        UNIQUE,     -- set once LinkedIn confirms the post
  published_at       TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- True when a post failed in a way where LinkedIn may still have published it
-- (timeout, crash mid-request). "Try again" asks the user to check first.
ALTER TABLE scheduled_posts ADD COLUMN IF NOT EXISTS outcome_unknown BOOLEAN NOT NULL DEFAULT false;

-- The worker only looks at due posts that are still scheduled.
CREATE INDEX IF NOT EXISTS scheduled_posts_due_idx
  ON scheduled_posts (next_attempt_at)
  WHERE status = 'scheduled';

-- Every publish attempt, for auditing and debugging.
CREATE TABLE IF NOT EXISTS post_attempts (
  id              BIGSERIAL PRIMARY KEY,
  post_id         BIGINT      NOT NULL REFERENCES scheduled_posts(id) ON DELETE CASCADE,
  attempt_number  INTEGER     NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL,
  finished_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome         TEXT        NOT NULL CHECK (outcome IN ('published', 'retry', 'failed')),
  http_status     INTEGER,
  error_message   TEXT,
  UNIQUE (post_id, attempt_number)
);

-- An optional photo or video attached to a post. The file is kept here until the
-- post is published (Render's disk is wiped on restart), then the bytes are cleared.
CREATE TABLE IF NOT EXISTS post_media (
  post_id             BIGINT      PRIMARY KEY REFERENCES scheduled_posts(id) ON DELETE CASCADE,
  media_type          TEXT        NOT NULL CHECK (media_type IN ('image', 'video')),
  mime_type           TEXT        NOT NULL,
  file_name           TEXT        NOT NULL,
  size_bytes          INTEGER     NOT NULL,
  data                BYTEA,                  -- NULL once published
  linkedin_asset_urn  TEXT,                   -- set after upload; retries reuse it
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only this app's server (connecting as the table owner) may touch these tables.
-- On Supabase this blocks the auto-generated public REST API; owners bypass RLS.
ALTER TABLE linkedin_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states      ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_posts   ENABLE ROW LEVEL SECURITY;
ALTER TABLE post_attempts     ENABLE ROW LEVEL SECURITY;
ALTER TABLE post_media        ENABLE ROW LEVEL SECURITY;
