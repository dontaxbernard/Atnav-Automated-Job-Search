-- D1 schema for the Atnav job site. Apply with:
--   npx wrangler d1 execute atnav --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,          -- ats:slug:job id
  board TEXT NOT NULL,          -- ats:slug, to close roles a board no longer lists
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  comp TEXT,
  function TEXT NOT NULL,
  segment TEXT NOT NULL,
  level TEXT NOT NULL,
  places TEXT NOT NULL,         -- JSON array, Remote first
  geo TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'full_time', -- full_time | contract
  sponsor TEXT,                 -- yes | no | NULL (posting doesn't say)
  years INTEGER,                -- fewest years of experience the posting asks for
  edge TEXT,                    -- why a security and compliance background helps here, or NULL
  stage TEXT,                   -- seed | series_a | series_b | growth, from the board config
  summary TEXT,                 -- one or two sentences from the posting on what the job is (migrations/0001-role-summary.sql)
  first_seen TEXT NOT NULL,     -- the board's posting day (YYYY-MM-DD) when earlier, else the time we first read it (ISO)
  last_seen TEXT NOT NULL,      -- when a board read last listed it (ISO time)
  found_at TEXT,                -- when we first read it (ISO time), never changed (migrations/0002-role-found-at.sql)
  open INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS roles_open ON roles (open, first_seen);
CREATE INDEX IF NOT EXISTS roles_board ON roles (board, last_seen);

CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  prefs TEXT NOT NULL,          -- JSON: one search (functions, segments, levels, ...) or a list of up to 3
  token TEXT NOT NULL UNIQUE,   -- for the confirm and unsubscribe links
  confirmed INTEGER NOT NULL DEFAULT 0,
  frequency TEXT NOT NULL DEFAULT 'weekly' CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  created_at TEXT NOT NULL,
  last_sent TEXT
);

CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- "More like this" / "Not for me" votes from the emails.
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('more', 'less')),
  at TEXT NOT NULL
);

-- First visits, so the page tour shows once per visitor. Only a salted SHA-256 of the IP address is
-- kept, never the address itself; rows older than 180 days are deleted by the cron.
CREATE TABLE IF NOT EXISTS visitors (
  hash TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  tour TEXT CHECK (tour IN ('done', 'skipped'))
);

-- Sign-up attempts per visitor hash, for the 5-an-hour limit. Kept a day.
CREATE TABLE IF NOT EXISTS signups (hash TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS signups_hash ON signups (hash, at);

-- Former teammates who chose to offer referrals at the company they work at now (from the searches
-- page or the "I got a job" page). Shown on that company's roles; removed by the link in their email.
CREATE TABLE IF NOT EXISTS referrers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  company TEXT NOT NULL,        -- as named in the boards list
  linkedin TEXT NOT NULL,       -- https://www.linkedin.com/in/...
  token TEXT NOT NULL UNIQUE,   -- for the remove link
  created_at TEXT NOT NULL,
  UNIQUE (email, company)
);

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
