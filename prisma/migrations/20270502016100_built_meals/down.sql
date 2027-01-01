-- Down for 20270502016100_built_meals (BOWL-SERVER). The parts of every built meal and every "Your usual" go. The foods and
-- the lines in the day stay, with their names and numbers. Deploy the server without built meals first.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP TABLE IF EXISTS "built_meals";

COMMIT;
