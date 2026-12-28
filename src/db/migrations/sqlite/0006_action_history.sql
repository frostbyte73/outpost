CREATE TABLE action_configs (name TEXT PRIMARY KEY, allowlist TEXT NOT NULL);
CREATE TABLE action_revisions (id TEXT PRIMARY KEY, action TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX action_revisions_action ON action_revisions (action);
CREATE TABLE action_revision_bodies (sha TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE action_edits (session_id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE TABLE permission_group_revisions (id TEXT PRIMARY KEY, grp TEXT NOT NULL, at INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE INDEX permission_group_revisions_grp ON permission_group_revisions (grp);
CREATE TABLE blobs (digest TEXT PRIMARY KEY, text TEXT NOT NULL);
