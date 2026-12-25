-- Reverse of 20270502013800_tour_state: drops the two columns it adds. Every row and every other setting stays; what is
-- lost is who skipped the tour and which tips a person has seen, so the phone shows them again. Take the server that
-- reads the columns back first: it names them in every read of the row.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "UserPreferences"
  DROP COLUMN IF EXISTS "tour_seen",
  DROP COLUMN IF EXISTS "tour_skipped_at";

COMMIT;
