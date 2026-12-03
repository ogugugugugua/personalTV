-- Migration 001 (PRAGMA user_version = 1)
CREATE TABLE sources (
  source_key      TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  license_state   TEXT NOT NULL CHECK (license_state IN (
                    'offline_authorized', 'official_player_only', 'pending_review', 'topic_only'
                  )),
  permission_note TEXT NOT NULL,
  created_at_ms   INTEGER NOT NULL
);

CREATE TABLE items (
  item_id         TEXT PRIMARY KEY,
  source_key      TEXT NOT NULL REFERENCES sources(source_key),
  external_key    TEXT NOT NULL,
  title           TEXT NOT NULL,
  series          TEXT,
  series_order    INTEGER,
  asset_sha256    TEXT NOT NULL CHECK (length(asset_sha256) = 64),
  bytes           INTEGER NOT NULL CHECK (bytes > 0),
  duration_ms     INTEGER NOT NULL CHECK (duration_ms > 0),
  integrated_lufs REAL,
  true_peak_dbtp  REAL,
  ready_state     TEXT NOT NULL CHECK (ready_state IN ('ready', 'disabled')),
  imported_at_ms  INTEGER NOT NULL,
  UNIQUE (source_key, external_key)
);

CREATE TABLE play_progress (
  item_id         TEXT PRIMARY KEY REFERENCES items(item_id),
  asset_sha256    TEXT NOT NULL,
  position_ms     INTEGER NOT NULL CHECK (position_ms >= 0),
  updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE events (
  event_id        TEXT PRIMARY KEY, -- select command uses commandId for durable idempotency
  occurred_at_ms  INTEGER NOT NULL,
  night_id        TEXT NOT NULL,    -- split at 12:00 Asia/Shanghai YYYY-MM-DD
  kind            TEXT NOT NULL,
  origin          TEXT NOT NULL CHECK (origin IN ('user_app_key', 'auto_playout', 'synthetic_healthcheck')),
  item_id         TEXT REFERENCES items(item_id),
  payload_json    TEXT NOT NULL
);
CREATE INDEX idx_events_night_origin ON events (night_id, origin);

CREATE TABLE app_state (
  singleton_id             INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  current_playback_id      TEXT,
  current_item_id          TEXT REFERENCES items(item_id),
  play_intent              TEXT NOT NULL CHECK (play_intent IN ('playing', 'paused', 'idle')),
  manual_ownership         INTEGER NOT NULL DEFAULT 0 CHECK (manual_ownership IN (0, 1)),
  resume_position_ms       INTEGER NOT NULL DEFAULT 0 CHECK (resume_position_ms >= 0),
  last_successful_play_ms  INTEGER,
  updated_at_ms            INTEGER NOT NULL
);

INSERT OR IGNORE INTO app_state (
  singleton_id,
  current_playback_id,
  current_item_id,
  play_intent,
  manual_ownership,
  resume_position_ms,
  last_successful_play_ms,
  updated_at_ms
) VALUES (1, NULL, NULL, 'idle', 0, 0, NULL, 0);
