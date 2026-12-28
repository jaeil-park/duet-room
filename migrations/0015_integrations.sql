CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  url TEXT,
  token_hash TEXT UNIQUE,
  participant_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
