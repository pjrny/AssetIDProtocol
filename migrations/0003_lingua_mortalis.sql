-- Lingua Mortalis integration: link an asset to an external reference without storing any secret.
-- source:       where the asset came from ('web' = public upload, 'lingua-mortalis' = minted Codex key card)
-- external_ref: lowercase hex SHA-256 public fingerprint of the key (never the key itself)
-- external_meta: small JSON, e.g. {"keyVersion":2}
ALTER TABLE assets ADD COLUMN source TEXT NOT NULL DEFAULT 'web';
ALTER TABLE assets ADD COLUMN external_ref TEXT;
ALTER TABLE assets ADD COLUMN external_meta TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_source_ref ON assets(source, external_ref) WHERE external_ref IS NOT NULL;
