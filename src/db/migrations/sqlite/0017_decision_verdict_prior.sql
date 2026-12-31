-- The item's state and reason just before a verdict, which an undo of that verdict restores
ALTER TABLE decision_verdict ADD COLUMN prior_state TEXT;
ALTER TABLE decision_verdict ADD COLUMN prior_reason TEXT;
