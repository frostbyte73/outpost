CREATE TABLE usage_entries (id INTEGER PRIMARY KEY, model TEXT NOT NULL, cost_usd REAL NOT NULL, at INTEGER NOT NULL);
CREATE INDEX usage_entries_at ON usage_entries (at);
CREATE TABLE usage_last_seen (session_id TEXT PRIMARY KEY, cost_usd REAL NOT NULL, at INTEGER NOT NULL);
CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE vapid_keys (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL, subject TEXT, origin TEXT NOT NULL CHECK (origin IN ('imported','generated')));
CREATE TABLE integration_snapshots (name TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE evals (id TEXT PRIMARY KEY, action TEXT NOT NULL, edit_session_id TEXT NOT NULL, posted_at INTEGER NOT NULL, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE TABLE eval_baselines (key TEXT PRIMARY KEY, output TEXT NOT NULL, created_at INTEGER NOT NULL);
