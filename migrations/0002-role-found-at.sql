-- Run once on the live database before deploying the version that counts roles as new by when
-- Atnav first read them (after 0001-role-summary.sql):
--   npx wrangler d1 execute atnav --remote --file=migrations/0002-role-found-at.sql
-- (A new database gets this column from schema.sql and doesn't need it.)
ALTER TABLE roles ADD COLUMN found_at TEXT;
UPDATE roles SET found_at = first_seen WHERE found_at IS NULL;
