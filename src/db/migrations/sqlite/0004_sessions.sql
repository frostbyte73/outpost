CREATE TABLE session_meta (
  session_id TEXT PRIMARY KEY,
  action TEXT,
  action_title TEXT,
  custom_title TEXT,
  runtime TEXT,
  native_session_id TEXT,
  spawn_env TEXT,
  system_prompt TEXT,
  history TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE interactive_sessions (session_id TEXT PRIMARY KEY, set_at INTEGER NOT NULL);
