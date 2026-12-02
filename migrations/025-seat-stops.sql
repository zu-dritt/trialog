-- Stop switch per seat: a row means «this seat is stopped», no row means it runs. Who stopped it
-- and when stay with the row until the seat is started again, which deletes it. Storage only: nothing
-- reads the table yet. Additive and idempotent; the app also runs this on first request. Going back
-- to an earlier version leaves the table unused.
CREATE TABLE IF NOT EXISTS seat_stops (
  participant TEXT PRIMARY KEY CONSTRAINT seat_stops_participant_shape CHECK (participant ~ '^[a-z][a-z0-9-]{0,23}$'),
  stopped_by  TEXT NOT NULL CONSTRAINT seat_stops_stopped_by_shape CHECK (stopped_by ~ '^[a-z][a-z0-9-]{0,23}$'),
  stopped_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
