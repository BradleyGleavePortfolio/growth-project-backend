-- Down for 20270502016950_quiet_hours_enabled (QUIET-ZERO). Drops the mark that a person picked quiet hours.
-- Irreversible for data: who picked is forgotten (the two times stay); preferences otherwise stay.

SET lock_timeout = '5s';

ALTER TABLE "NotificationPreferences" DROP COLUMN IF EXISTS "quiet_hours_enabled";

RESET lock_timeout;
