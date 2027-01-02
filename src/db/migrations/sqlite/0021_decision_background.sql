-- What the decision is about, so the card reads without the job's context; NULL on older rows and per-item approvals
ALTER TABLE decision_item ADD COLUMN background TEXT;
