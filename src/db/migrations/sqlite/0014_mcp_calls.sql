CREATE TABLE mcp_calls (
  call_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  boot TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  error TEXT,
  at INTEGER NOT NULL
);
