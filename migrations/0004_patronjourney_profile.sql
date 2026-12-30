-- PatronJourney profile photos: one asset per (external_ref, photo_version).
-- Lingua Mortalis keeps uniqueness on (source, external_ref).
ALTER TABLE assets ADD COLUMN photo_version INTEGER;
DROP INDEX IF EXISTS idx_assets_source_ref;
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_source_ref
  ON assets(source, external_ref)
  WHERE external_ref IS NOT NULL AND source != 'patronjourney-profile';
CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_pj_profile_ref_ver
  ON assets(source, external_ref, photo_version)
  WHERE source = 'patronjourney-profile' AND external_ref IS NOT NULL;
