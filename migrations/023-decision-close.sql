-- Closing a decision card (hub #2178): the one who raised it, the one it is addressed to or the
-- orchestrator closes it as done or dropped, with an optional short note. A closed card drops out
-- of every open list. Additive and idempotent; the app also runs this on first request. Existing
-- cards keep NULL (open). Going back leaves the columns unused.
ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS closed_by TEXT CONSTRAINT decision_cards_closed_by_shape CHECK (closed_by ~ '^[a-z][a-z0-9-]{0,23}$');
ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS close_outcome TEXT CONSTRAINT decision_cards_close_outcome_check CHECK (close_outcome IN ('done', 'dropped'));
ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS close_note TEXT CONSTRAINT decision_cards_close_note_length CHECK (char_length(close_note) <= 200);
