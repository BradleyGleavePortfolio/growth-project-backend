-- Reverse of 20270502015000_roman_quiet: takes the rule on "CoachAlert" and the trigger on "AuditLog" away.
-- The deleted alerts, inbox rows, pushes and audit rows, and the line cut out of Roman's replies, cannot be brought back.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "CoachAlert" DROP CONSTRAINT IF EXISTS "CoachAlert_alert_type_check";

DROP TRIGGER IF EXISTS "AuditLog_skip_roman_safety_route" ON "AuditLog";
DROP FUNCTION IF EXISTS "audit_log_skip_roman_safety_route"();

COMMIT;
