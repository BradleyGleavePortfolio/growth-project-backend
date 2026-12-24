-- Reverse of 20270502013400_session_series: drops the column it adds. Every session and every other column
-- stays: the sessions of a row go on as single sessions, and which of them belonged together is lost.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "CoachingSession"
  DROP COLUMN IF EXISTS "series_id";

COMMIT;
