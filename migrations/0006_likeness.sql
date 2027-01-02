-- Private likeness source: opaque asset records, grants, and optional reference blobs.
-- Additive and safe to apply before the Worker that reads these tables is deployed.
-- Routes return 503 {"error":"migration required"} until this migration has run.
-- Existing licenses rows hang off public assets; this source keeps grants in likeness_licenses.

CREATE TABLE IF NOT EXISTS likeness_assets (
  id TEXT PRIMARY KEY,
  external_ref TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  consent_json TEXT NOT NULL,
  retain_until TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_likeness_retain ON likeness_assets(retain_until);

CREATE TABLE IF NOT EXISTS likeness_licenses (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  grantee TEXT NOT NULL,
  expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  FOREIGN KEY(asset_id) REFERENCES likeness_assets(id)
);
CREATE INDEX IF NOT EXISTS idx_likeness_licenses_asset ON likeness_licenses(asset_id, scope, status);

CREATE TABLE IF NOT EXISTS likeness_refs (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  pose TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(asset_id) REFERENCES likeness_assets(id)
);
CREATE INDEX IF NOT EXISTS idx_likeness_refs_asset ON likeness_refs(asset_id);
