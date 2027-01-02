-- Down for 20270502017400_billing_paused_until. Only what was kept of the pause is gone; the pause itself is at Stripe.
-- Deploy the server without PAUSE-TRUE first.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientPurchase" DROP COLUMN IF EXISTS "billing_paused_until";

COMMIT;
