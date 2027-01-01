-- The plan a 'plan' sequence decides: JSON {"kind":"initial"|"reconciliation","at":<ms>}. NULL on other kinds and on rows saved before it.
ALTER TABLE decision_sequence ADD COLUMN plan_target TEXT;
