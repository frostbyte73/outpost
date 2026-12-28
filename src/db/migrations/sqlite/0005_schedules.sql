CREATE TABLE schedules (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX schedule_runs_schedule ON schedule_runs (schedule_id);
CREATE TABLE schedule_edits (session_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
