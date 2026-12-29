CREATE TABLE allowlist_rules (scope TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('tool','bash','mcp','path')), value TEXT NOT NULL, PRIMARY KEY (scope, kind, value));
CREATE TABLE allowlist_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE approval_modes (session_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN ('ask','accept-edits','plan','bypass')));
