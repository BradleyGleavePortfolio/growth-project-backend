-- 20270502014900_unpaid_plan_choice (UNPAID-CHOICE-BE; owner #203-E233): what a coach chose for a client whose plan
-- stayed unpaid past day 10: 'remove' (off the active roster) or 'keep' (on the free package). One row per plan and
-- cycle: cycle_entered_at is DunningState.entered_at, the day of the first failed payment, so a later failure asks
-- again. Who waits for a choice is worked out at reading and never stored. done_at is null while a Remove is still
-- being finished; the hourly billing job takes such a row up again.
-- Adds one table and nothing else: no row is read or written here. Reverse: down.sql.
-- RIGHTS: server only, as the billing rows beside it (20270502003500): nothing for PUBLIC, anon and authenticated.
-- Live proof: test/rls/unpaid-choice-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "UnpaidPlanChoice" (
    "id" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,
    "cycle_entered_at" TIMESTAMP(3) NOT NULL,
    "coach_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "choice" TEXT NOT NULL,
    "chosen_at" TIMESTAMP(3) NOT NULL,
    "chosen_by" TEXT NOT NULL,
    "done_at" TIMESTAMP(3),

    CONSTRAINT "UnpaidPlanChoice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UnpaidPlanChoice_choice_check" CHECK ("choice" IN ('remove', 'keep'))
);

CREATE UNIQUE INDEX "UnpaidPlanChoice_purchase_id_cycle_entered_at_key" ON "UnpaidPlanChoice"("purchase_id", "cycle_entered_at");
CREATE INDEX "UnpaidPlanChoice_coach_id_client_id_idx" ON "UnpaidPlanChoice"("coach_id", "client_id");
CREATE INDEX "UnpaidPlanChoice_client_id_idx" ON "UnpaidPlanChoice"("client_id");

ALTER TABLE "UnpaidPlanChoice" ADD CONSTRAINT "UnpaidPlanChoice_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "ClientPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UnpaidPlanChoice" ADD CONSTRAINT "UnpaidPlanChoice_coach_id_fkey" FOREIGN KEY ("coach_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UnpaidPlanChoice" ADD CONSTRAINT "UnpaidPlanChoice_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "UnpaidPlanChoice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UnpaidPlanChoice" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "UnpaidPlanChoice" FROM PUBLIC, anon, authenticated;
CREATE POLICY "p_unpaidplanchoice_service_role_all" ON "UnpaidPlanChoice"
    AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;
