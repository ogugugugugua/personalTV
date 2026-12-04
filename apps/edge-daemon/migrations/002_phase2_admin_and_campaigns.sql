-- Migration 002 (PRAGMA user_version = 2)
-- Strictly additive Phase 2 schema (zero changes to Migration 001 tables)
-- Preserves last-good v1 binary forward/backward compatibility via schema_meta.

CREATE TABLE IF NOT EXISTS schema_meta (
  singleton_id           INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  schema_version         INTEGER NOT NULL,
  min_compatible_version INTEGER NOT NULL
);

INSERT OR REPLACE INTO schema_meta (singleton_id, schema_version, min_compatible_version)
VALUES (1, 2, 1);

CREATE TABLE IF NOT EXISTS inbox (
  submission_id             TEXT PRIMARY KEY,
  raw_url                   TEXT NOT NULL,
  user_note                 TEXT,
  user_voice_path           TEXT,
  sender_label              TEXT NOT NULL,
  target_campaign_draft_id  TEXT,
  status                    TEXT NOT NULL CHECK (status IN ('received', 'verified', 'published', 'rejected')),
  item_id                   TEXT REFERENCES items(item_id) ON DELETE SET NULL,
  pinned                    INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  received_at_ms            INTEGER NOT NULL,
  updated_at_ms             INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_revisions (
  revision                INTEGER PRIMARY KEY AUTOINCREMENT,
  config_json             TEXT NOT NULL,
  diff_summary_json       TEXT NOT NULL,
  applied_at_ms           INTEGER NOT NULL,
  is_active               INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  rollback_from_revision  INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_config_revision
ON config_revisions (is_active)
WHERE is_active = 1;

CREATE TABLE IF NOT EXISTS campaign_revisions (
  campaign_id     TEXT NOT NULL,
  revision        INTEGER NOT NULL CHECK (revision > 0),
  state           TEXT NOT NULL CHECK (state IN ('draft', 'published', 'superseded', 'withdrawn')),
  title           TEXT NOT NULL,
  first_night_id  TEXT NOT NULL,
  edit_version    INTEGER NOT NULL CHECK (edit_version > 0),
  published_at_ms INTEGER,
  created_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, revision)
);

CREATE UNIQUE INDEX IF NOT EXISTS one_published_campaign_revision
ON campaign_revisions (campaign_id)
WHERE state = 'published';

CREATE TABLE IF NOT EXISTS campaign_episodes (
  campaign_id           TEXT NOT NULL,
  revision              INTEGER NOT NULL,
  episode_no            INTEGER NOT NULL CHECK (episode_no BETWEEN 1 AND 5),
  item_id               TEXT REFERENCES items(item_id) ON DELETE SET NULL,
  expected_content_hash TEXT NOT NULL CHECK (length(expected_content_hash) = 64),
  short_title           TEXT NOT NULL,
  question_text         TEXT NOT NULL,
  evidence_json         TEXT NOT NULL,
  recap_json            TEXT,
  PRIMARY KEY (campaign_id, revision, episode_no),
  FOREIGN KEY (campaign_id, revision) REFERENCES campaign_revisions (campaign_id, revision) ON DELETE CASCADE,
  UNIQUE (campaign_id, revision, item_id)
);

CREATE INDEX IF NOT EXISTS idx_inbox_status_received
ON inbox (status, pinned DESC, received_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_revisions_state
ON campaign_revisions (state, first_night_id);
