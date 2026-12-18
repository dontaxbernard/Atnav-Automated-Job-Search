-- Run once on the live database before deploying the version with "Pass it on" and "I landed":
--   npx wrangler d1 execute atnav --remote --file=migrations/0003-community.sql
-- (A new database gets these tables from schema.sql and doesn't need it.)
-- "Pass it on": a visitor sent a role that wasn't for them to the people who search for that kind of
-- work. hash is the visitor's salted IP hash (never the address), so one person counts once a role.
CREATE TABLE IF NOT EXISTS passes (
  role_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (role_id, hash)
);
CREATE INDEX IF NOT EXISTS passes_at ON passes (at);

-- "I landed": people who got a job, for the page's quiet count. A first name is shown only when they
-- asked (show = 1) and we approved it on the admin page (approved = 1).
CREATE TABLE IF NOT EXISTS landed (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT,
  name TEXT,
  show INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS landed_at ON landed (at);
