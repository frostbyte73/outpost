CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  doc TEXT NOT NULL
);
CREATE TABLE job_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  UNIQUE (job_id, event_id)
);
CREATE INDEX job_events_by_job ON job_events (job_id, seq);
CREATE TABLE jobs_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_linear_sync_at INTEGER);
