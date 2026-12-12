// db.js — SQLite mirror of schema.sql so the service boots with no infrastructure.
// Same tables/columns/states as the Postgres canonical schema; types simplified
// (TEXT ids via crypto.randomUUID, JSON stored as TEXT, timestamps ISO strings).
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const DATA_DIR = process.env.RAIL_DATA_DIR || path.join(__dirname, "..", ".data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "rail_media.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE, display_name TEXT, kind TEXT,
  seats INTEGER, status TEXT, onboarding_email TEXT,
  roles_posted INTEGER, hires INTEGER, onboarding_status TEXT, onboarding_queued_at TEXT,
  created_at TEXT);

CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY, tenant_id TEXT, username TEXT, line TEXT,
  avatar_cfg TEXT, created_at TEXT, UNIQUE(tenant_id, username));

CREATE TABLE IF NOT EXISTS shows (
  id TEXT PRIMARY KEY, tenant_id TEXT, title TEXT, slug TEXT, description TEXT,
  line TEXT, language TEXT, explicit INTEGER, cover_key TEXT, category TEXT,
  rss_token TEXT, visibility TEXT, created_at TEXT, UNIQUE(tenant_id, slug));

CREATE TABLE IF NOT EXISTS show_hosts (
  show_id TEXT, host_id TEXT, role TEXT, PRIMARY KEY(show_id, host_id));

CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY, show_id TEXT, tenant_id TEXT, title TEXT, description TEXT,
  episode_no INTEGER, season_no INTEGER, status TEXT, capture_mode TEXT,
  source_asset_id TEXT, duration_s REAL, transcript TEXT, chapters TEXT,
  published_at TEXT, created_at TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY, tenant_id TEXT, episode_id TEXT, kind TEXT, bucket TEXT,
  object_key TEXT, content_type TEXT, bytes INTEGER, checksum TEXT, created_at TEXT,
  UNIQUE(bucket, object_key));

CREATE TABLE IF NOT EXISTS renditions (
  id TEXT PRIMARY KEY, episode_id TEXT, protocol TEXT, bitrate_kbps INTEGER,
  codec TEXT, playlist_key TEXT, file_key TEXT, bytes INTEGER, is_master INTEGER,
  created_at TEXT);

CREATE TABLE IF NOT EXISTS transcode_jobs (
  id TEXT PRIMARY KEY, episode_id TEXT, state TEXT, attempt INTEGER, profile TEXT,
  progress INTEGER, error TEXT, enqueued_at TEXT, started_at TEXT, finished_at TEXT);

CREATE TABLE IF NOT EXISTS moderation_reviews (
  id TEXT PRIMARY KEY, episode_id TEXT, state TEXT, auto_flags TEXT, reviewer TEXT,
  notes TEXT, decided_at TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS avatar_renders (
  id TEXT PRIMARY KEY, episode_id TEXT, host_id TEXT, voice TEXT, source TEXT,
  script TEXT, state TEXT, output_asset_id TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS listen_progress (
  listener_id TEXT, episode_id TEXT, position_s REAL, completed INTEGER,
  updated_at TEXT, PRIMARY KEY(listener_id, episode_id));

CREATE TABLE IF NOT EXISTS play_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT, show_id TEXT, tenant_id TEXT,
  listener_id TEXT, event TEXT, position_s REAL, client TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS episode_stats (
  episode_id TEXT PRIMARY KEY, starts INTEGER, completes INTEGER,
  unique_listeners INTEGER, avg_pct REAL, updated_at TEXT);

-- ---- Rail Feed (short-form vertical video) ----
CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY, tenant_id TEXT, author_host_id TEXT, line TEXT, caption TEXT,
  format TEXT, capture_mode TEXT, topic TEXT, status TEXT, source_asset_id TEXT,
  duration_s REAL, transcript TEXT, feeds_ranking INTEGER, published_at TEXT,
  created_at TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS clip_participants (
  clip_id TEXT, host_id TEXT, label TEXT, role TEXT, PRIMARY KEY(clip_id, host_id));

CREATE TABLE IF NOT EXISTS filter_jobs (
  id TEXT PRIMARY KEY, clip_id TEXT, state TEXT, detections TEXT,
  output_asset_id TEXT, error TEXT, created_at TEXT, finished_at TEXT);

CREATE TABLE IF NOT EXISTS follows (
  follower_id TEXT, target_kind TEXT, target_id TEXT, created_at TEXT,
  PRIMARY KEY(follower_id, target_kind, target_id));

CREATE TABLE IF NOT EXISTS feed_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, clip_id TEXT, tenant_id TEXT, viewer_id TEXT,
  event TEXT, watch_ms INTEGER, client TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS clip_stats (
  clip_id TEXT PRIMARY KEY, impressions INTEGER, completes INTEGER, likes INTEGER,
  saves INTEGER, boards INTEGER, avg_watch_ms REAL, completion_rate REAL,
  rank_score REAL, updated_at TEXT);

CREATE INDEX IF NOT EXISTS ix_ep_show ON episodes(show_id, published_at);
CREATE INDEX IF NOT EXISTS ix_job_state ON transcode_jobs(state, enqueued_at);
CREATE INDEX IF NOT EXISTS ix_ev_show ON play_events(show_id, created_at);
CREATE INDEX IF NOT EXISTS ix_clip_line ON clips(line, published_at);
CREATE INDEX IF NOT EXISTS ix_clipstats_rank ON clip_stats(rank_score);
CREATE INDEX IF NOT EXISTS ix_feedev_clip ON feed_events(clip_id, event);
`);

// migrations for databases created before the tenant seat/status columns existed
for (const col of ["seats INTEGER", "status TEXT", "onboarding_email TEXT",
  "roles_posted INTEGER", "hires INTEGER", "onboarding_status TEXT", "onboarding_queued_at TEXT"]) {
  try { db.exec(`ALTER TABLE tenants ADD COLUMN ${col}`); } catch { /* already exists */ }
}

module.exports = { db, DATA_DIR };
