-- When a Reject's or Ask's turn reached the author; NULL while it waits for the author to be idle
ALTER TABLE decision_verdict ADD COLUMN sent_at INTEGER;
-- Every reject before this was sent as it was recorded
UPDATE decision_verdict SET sent_at = at WHERE verdict = 'reject';
