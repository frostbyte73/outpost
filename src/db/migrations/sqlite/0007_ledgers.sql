CREATE TABLE runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX runs_started_at ON runs (started_at);
CREATE TABLE action_runs (id TEXT PRIMARY KEY, action TEXT NOT NULL, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX action_runs_started_at ON action_runs (started_at);
CREATE TABLE journal (action TEXT NOT NULL, at INTEGER NOT NULL, job_id TEXT NOT NULL, step_id TEXT, outcome TEXT NOT NULL, lesson TEXT NOT NULL);
CREATE INDEX journal_action_at ON journal (action, at);
