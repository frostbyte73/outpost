CREATE TABLE pending_approvals (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, enqueued_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE TABLE approval_grants (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool TEXT NOT NULL, input_key TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX approval_grants_match ON approval_grants (session_id, tool, input_key);
