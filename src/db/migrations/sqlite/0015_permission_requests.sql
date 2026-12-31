CREATE TABLE permission_requests (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tool_use_id TEXT,
  action TEXT NOT NULL,
  step_id TEXT,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  reason TEXT,
  cwd TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('open', 'granted-once', 'denied', 'external-write', 'expired')),
  verdict_source TEXT,
  verdict_reason TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE UNIQUE INDEX permission_requests_call ON permission_requests (session_id, tool_use_id) WHERE tool_use_id IS NOT NULL;
CREATE INDEX permission_requests_open ON permission_requests (expires_at) WHERE outcome = 'open';
