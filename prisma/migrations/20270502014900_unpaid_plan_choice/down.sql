-- Down for 20270502014900_unpaid_plan_choice (UNPAID-CHOICE-BE). Drops the one table it made (its keys, indexes and
-- policy go with it). Every choice is forgotten: a client who was kept is asked about again, and a Remove that was
-- not finished is no longer taken up. No plan, package or client changes.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "UnpaidPlanChoice";

COMMIT;
