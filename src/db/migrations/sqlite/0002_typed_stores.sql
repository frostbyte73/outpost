CREATE TABLE imports (store TEXT PRIMARY KEY, files TEXT NOT NULL, imported_at INTEGER NOT NULL);
CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE session_seen (session_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
CREATE TABLE session_seen_meta (id INTEGER PRIMARY KEY CHECK (id = 1), initialized_at INTEGER NOT NULL);
