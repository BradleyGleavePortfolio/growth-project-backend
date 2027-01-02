-- PAUSE-TRUE: until when a plan's billing is paused at Stripe (ClientPurchase."billing_paused_until"), so that the client
-- reads the pause and not a charge that will not come.
--   NULL         Stripe was not asked yet: every plan there is today. The next notice or the next look fills it.
--   1970-01-01   Stripe bills the plan.
--   later        paused until then; 9999-12-31 when nobody set an end.
-- One empty column: no row is rewritten. Row security on "ClientPurchase" is unchanged: who may read a plan reads this with
-- it. What is charged, and when, stays Stripe's alone. Reverse: down.sql.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientPurchase" ADD COLUMN "billing_paused_until" TIMESTAMP(3);

COMMIT;
