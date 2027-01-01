-- 20270502016000_shopping_list (SHOP-V1-BE-1; pictures 4 to 9 of the one shopping list): a food can be ticked or taken
-- off, with a way back.
-- "ListItem"."off_at": empty on every row of today and on every row the server of today writes. Set, the row is off the
-- list: it waits a day for an Undo, then the server deletes it when the same person's list is read or changed. A server
-- without SHOP-V1-BE-1 does not know the column and shows such a row again, so nothing is lost on a way back.
-- "ShoppingPlanMark": the food of a planned meal is worked out from the plan at every read and stands in no table; a row
-- here says only how much of one food of one meal on one day a client ticked (checked_to) or took off (off_to); a whole
-- meal that is off is 1. So an amount the coach changes later opens only the difference. It holds a digest, never the
-- name of a food. It goes with its day, its person or its meal's place in the plan.
-- Row security, forced: a person reads only their own rows. No insert, update or delete policy: only the server's
-- service-role connection writes, and anon has no rights. A coach has none on a client's rows.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/shopping-list-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "ListItem" ADD COLUMN "off_at" TIMESTAMP(3);
COMMENT ON COLUMN "ListItem"."off_at" IS
  '20270502016000: taken off the shopping list at this time; the row goes for good a day later (SHOP-V1-BE-1).';

CREATE TABLE "ShoppingPlanMark" (
    "user_id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "slot_id" TEXT NOT NULL,
    "part" TEXT NOT NULL,
    "checked_to" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "off_to" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "ShoppingPlanMark_pkey" PRIMARY KEY ("user_id","day","slot_id","part")
);

CREATE INDEX "ShoppingPlanMark_slot_id_idx" ON "ShoppingPlanMark"("slot_id");

ALTER TABLE "ShoppingPlanMark" ADD CONSTRAINT "ShoppingPlanMark_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ShoppingPlanMark" ADD CONSTRAINT "ShoppingPlanMark_slot_id_fkey" FOREIGN KEY ("slot_id") REFERENCES "DailyMealPlanSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShoppingPlanMark" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ShoppingPlanMark" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "ShoppingPlanMark" FROM anon;

CREATE POLICY "ShoppingPlanMark_own_select" ON "ShoppingPlanMark" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
COMMENT ON POLICY "ShoppingPlanMark_own_select" ON "ShoppingPlanMark" IS
  '20270502016000: a person reads only what they ticked or took off themselves.';
COMMENT ON TABLE "ShoppingPlanMark" IS
  '20270502016000: food of a planned meal that a client ticked or took off, for one day (SHOP-V1-BE-1); written only by the server.';

COMMIT;
