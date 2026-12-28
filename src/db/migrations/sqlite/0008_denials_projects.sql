CREATE TABLE denials (id TEXT PRIMARY KEY, action TEXT NOT NULL, at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX denials_action ON denials (action);
CREATE TABLE projects (cwd TEXT PRIMARY KEY, added_at INTEGER NOT NULL, project_key TEXT);
