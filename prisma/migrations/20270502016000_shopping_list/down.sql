-- Down for 20270502016000_shopping_list (SHOP-V1-BE-1). Every tick and every "Take off" of a planned meal's food goes. A
-- row that was taken off in the last day stands on the list again. Deploy the server without SHOP-V1-BE-1 first.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP TABLE IF EXISTS "ShoppingPlanMark";
ALTER TABLE "ListItem" DROP COLUMN IF EXISTS "off_at";

COMMIT;
