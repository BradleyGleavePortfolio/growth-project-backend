-- Down for 20270502017000_first_days (THIRTY-DAYS). Irreversible for data: the scan numbers clients typed in and the
-- coaches' two switches are deleted; nothing else is touched.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "FirstDaysScan";
ALTER TABLE "CoachPackage" DROP COLUMN IF EXISTS "first_days_scan", DROP COLUMN IF EXISTS "first_days";

COMMIT;
