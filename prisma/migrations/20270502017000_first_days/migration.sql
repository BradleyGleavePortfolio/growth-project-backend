-- 20270502017000_first_days (THIRTY-DAYS; owner #CABO-E86): the page "Your first 30 days".
--   * two switches on a package, both off for every package there is (constant defaults, no row is rewritten);
--   * the numbers of two body scans a client types in, for the first 30 days of one purchase.
-- Additive: no row and no column of today changes. Reverse: down.sql.
--
-- Row rules of "FirstDaysScan" (RLS enabled and forced; anon has no table access):
--   * a client reads only their own numbers;
--   * nobody else has a policy, the coach included: the coach's page goes through the API, which asks first whether the
--     client is theirs and shares Weigh-ins;
--   * no API role writes: the server writes through its service-role connection.
-- Live proof: test/rls/first-days-rls.spec.ts (rls-live-tests).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "CoachPackage" ADD COLUMN "first_days" BOOLEAN NOT NULL DEFAULT false,
                           ADD COLUMN "first_days_scan" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "FirstDaysScan" (
    "purchase_id" TEXT NOT NULL,
    "which" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "body_fat_pct" DOUBLE PRECISION NOT NULL,
    "lean_mass_lb" DOUBLE PRECISION,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FirstDaysScan_pkey" PRIMARY KEY ("purchase_id", "which"),
    CONSTRAINT "FirstDaysScan_which" CHECK ("which" IN ('first', 'second'))
);

CREATE INDEX "FirstDaysScan_client_id_idx" ON "FirstDaysScan"("client_id");

ALTER TABLE "FirstDaysScan" ADD CONSTRAINT "FirstDaysScan_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "ClientPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FirstDaysScan" ADD CONSTRAINT "FirstDaysScan_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FirstDaysScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FirstDaysScan" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "FirstDaysScan" FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE "FirstDaysScan" TO authenticated;

CREATE POLICY "FirstDaysScan_own_select" ON "FirstDaysScan" FOR SELECT TO authenticated
  USING ("client_id" = app.current_user_id());
CREATE POLICY "p_firstdaysscan_service_role_all" ON "FirstDaysScan"
  AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;
