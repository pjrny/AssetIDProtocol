PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS partners (
  partner_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'none',
  opted_in INTEGER NOT NULL DEFAULT 1,
  slug TEXT,
  reserved_slug TEXT,
  photo_version INTEGER,
  poster_ready INTEGER NOT NULL DEFAULT 0,
  asset_id TEXT,
  watermark_id TEXT,
  qr_target TEXT NOT NULL DEFAULT 'directory',
  target_url TEXT,
  updated_at TEXT,
  error TEXT,
  regen_count INTEGER NOT NULL DEFAULT 0,
  regen_window_start INTEGER NOT NULL DEFAULT 0,
  last_event_at TEXT,
  display_name TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cursors (
  key TEXT PRIMARY KEY,
  write_date TEXT NOT NULL,
  attachment_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS posters (
  partner_id INTEGER NOT NULL,
  format TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  photo_version INTEGER,
  PRIMARY KEY (partner_id, format)
);
