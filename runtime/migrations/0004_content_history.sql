-- Additive metadata. Missing fields on re-import preserve existing history.
ALTER TABLE broadcast_records ADD COLUMN details_json TEXT NOT NULL DEFAULT '{}';
