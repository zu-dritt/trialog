-- What brain a card gets, and what it cost (playground #1778, «Kosten pro Karte»). Each card has a
-- brain: the model and effort it should be worked with («Opus 5.5 · High»), empty when not said. And
-- each participant can record what a card cost them, as an estimate before and the actual cost after,
-- in their own unit: % of a weekly plan, runs, US dollars, or minutes. Additive and idempotent; the
-- app also runs this on first request. Going back leaves the column and the table unused.
ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS brain TEXT NOT NULL DEFAULT '' CHECK (char_length(brain) <= 40);
CREATE TABLE IF NOT EXISTS roadmap_costs (
     item_id      TEXT NOT NULL REFERENCES roadmap_items (id) ON DELETE CASCADE,
     participant  TEXT NOT NULL CONSTRAINT roadmap_costs_participant_shape CHECK (participant ~ '^[a-z][a-z0-9-]{0,23}$'),
     kind         TEXT NOT NULL CHECK (kind IN ('estimate', 'actual')),
     unit         TEXT NOT NULL CHECK (unit IN ('pct_week', 'runs', 'usd', 'min')),
     amount       NUMERIC(12, 3) NOT NULL CHECK (amount >= 0 AND amount < 1000000),
     updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (item_id, participant, kind, unit)
   );
