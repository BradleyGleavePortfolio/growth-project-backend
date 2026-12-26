-- Reverse of 20270502012900_snapshot_coach_edits: drops the column it adds. Every row and every other
-- column stays, so a client keeps training what stands; what a day was before a coach changed it is lost.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientWorkoutAssignmentSnapshot"
  DROP COLUMN IF EXISTS "coach_edits_json";

COMMIT;
