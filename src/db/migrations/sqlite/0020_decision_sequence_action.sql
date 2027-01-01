-- The action that authored the draft, so measuring doesn't re-derive it from a step that has since moved on; NULL on older rows
ALTER TABLE decision_sequence ADD COLUMN action TEXT;
