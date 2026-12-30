-- Allow byte-identical PatronJourney profile photos for different partners.
-- Other sources keep duplicate-image protection via a partial unique index.
-- SQLite cannot drop a column UNIQUE constraint in place, so the table is rebuilt.
-- D1 runs each migration inside a transaction, so PRAGMA foreign_keys = OFF has no effect.
-- Defer foreign key checks instead, and re-enable them before the transaction commits.
PRAGMA defer_foreign_keys = on;

CREATE TABLE assets_new (
  id TEXT PRIMARY KEY, creator_id TEXT NOT NULL, title TEXT NOT NULL,
  r2_key TEXT NOT NULL, mime_type TEXT NOT NULL, sha256 TEXT NOT NULL,
  watermark_id TEXT NOT NULL UNIQUE, c2pa_status TEXT NOT NULL DEFAULT 'pending',
  license_code TEXT NOT NULL DEFAULT 'ARR', license_url TEXT,
  max_downloads INTEGER, download_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'web', external_ref TEXT, external_meta TEXT,
  photo_version INTEGER,
  FOREIGN KEY(creator_id) REFERENCES creators(id)
);

INSERT INTO assets_new (
  id, creator_id, title, r2_key, mime_type, sha256, watermark_id, c2pa_status,
  license_code, license_url, max_downloads, download_count, expires_at, status, created_at,
  source, external_ref, external_meta, photo_version
)
SELECT
  id, creator_id, title, r2_key, mime_type, sha256, watermark_id, c2pa_status,
  license_code, license_url, max_downloads, download_count, expires_at, status, created_at,
  source, external_ref, external_meta, photo_version
FROM assets;

DROP TABLE assets;
ALTER TABLE assets_new RENAME TO assets;

CREATE INDEX IF NOT EXISTS idx_assets_watermark ON assets(watermark_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_sha256_scoped
  ON assets(sha256) WHERE source != 'patronjourney-profile';
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_source_ref
  ON assets(source, external_ref)
  WHERE external_ref IS NOT NULL AND source != 'patronjourney-profile';
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_pj_profile_ref_ver
  ON assets(source, external_ref, photo_version)
  WHERE source = 'patronjourney-profile' AND external_ref IS NOT NULL;

PRAGMA defer_foreign_keys = off;
