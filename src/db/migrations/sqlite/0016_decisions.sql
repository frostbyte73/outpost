-- One per decided draft. draft_ref is the caller's stable name for the draft within (job, step, kind): the write-draft id,
-- 'author-draft', a gate's name, 'plan'. No FK to jobs: node:sqlite enforces FKs, so JobQueue.delete would fail.
CREATE TABLE decision_sequence (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  step_id TEXT,
  draft_kind TEXT NOT NULL CHECK (draft_kind IN ('author_draft','gate','plan','write_draft')),
  draft_ref TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  draft_version INTEGER,
  stage INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  version_events TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX decision_sequence_draft ON decision_sequence (job_id, step_id, draft_kind, draft_ref);

CREATE TABLE decision_item (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL REFERENCES decision_sequence(id),
  author_id TEXT NOT NULL CHECK (length(author_id) BETWEEN 1 AND 40),
  position INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  draft_version INTEGER NOT NULL,
  title TEXT NOT NULL,
  choice TEXT NOT NULL,
  alternatives TEXT,
  no_alternative TEXT,
  reasoning TEXT NOT NULL,
  refs TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  render_as TEXT NOT NULL DEFAULT 'text' CHECK (render_as IN ('text','map','plan','mockup','call','pr_comment','review_comment')),
  state TEXT NOT NULL CHECK (state IN ('open','accepted','rejected','reopened','updated','reworded','dropped')),
  state_reason TEXT,
  was_choice TEXT,
  shown_at INTEGER,
  decided_at INTEGER,
  decided_by TEXT CHECK (decided_by IN ('user','session')),
  created_at INTEGER NOT NULL,
  UNIQUE (sequence_id, author_id),
  CHECK ((alternatives IS NULL) <> (no_alternative IS NULL))
);
CREATE INDEX decision_item_sequence ON decision_item (sequence_id, position);

-- Every verdict, undo included; item_id is NULL for a Decline of the whole draft.
CREATE TABLE decision_verdict (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL REFERENCES decision_sequence(id),
  item_id TEXT REFERENCES decision_item(id),
  verdict TEXT NOT NULL CHECK (verdict IN ('accept','reject','ask','decline','undo')),
  note TEXT,
  item_version INTEGER,
  sequence_version INTEGER NOT NULL,
  by TEXT NOT NULL DEFAULT 'user' CHECK (by IN ('user','session')),
  shown_at INTEGER,
  pressed_at INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX decision_verdict_sequence ON decision_verdict (sequence_id, at);

-- An item's Ask thread.
CREATE TABLE decision_message (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES decision_item(id),
  role TEXT NOT NULL CHECK (role IN ('you','author','system')),
  text TEXT NOT NULL CHECK (length(text) <= 16384),
  verdict_id TEXT UNIQUE REFERENCES decision_verdict(id),
  at INTEGER NOT NULL
);
CREATE INDEX decision_message_item ON decision_message (item_id, at);
