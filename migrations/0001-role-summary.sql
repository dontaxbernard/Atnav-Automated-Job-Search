-- Run once on the live database before deploying the version with role briefs:
--   npx wrangler d1 execute atnav --remote --file=migrations/0001-role-summary.sql
-- (A new database gets this column from schema.sql and doesn't need it.)
ALTER TABLE roles ADD COLUMN summary TEXT;
