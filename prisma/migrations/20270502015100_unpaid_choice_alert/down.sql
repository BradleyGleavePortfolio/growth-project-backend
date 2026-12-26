-- Down for 20270502015100_unpaid_choice_alert (UNPAID-ALERT-BE). Drops the one table it made. Who asked and who was told
-- is forgotten: once the table is back, a coach is told again after the phone has asked for the list.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "UnpaidChoiceAlert";

COMMIT;
