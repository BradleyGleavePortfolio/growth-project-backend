-- 20270502015100_unpaid_choice_alert (UNPAID-ALERT-BE; owner #203-E232): when a coach was last told of the clients whose
-- plan stayed unpaid, one row per coach. asked_at: the first time the coach's phone asked for the list; a build without
-- the page never asks, and nobody without a row is told. last_alerted_on is a day on the coach's own clock,
-- last_alerted_at the minute of it; notification_id is the row in the bell, while somebody waits.
-- Adds one table and nothing else: no row is read or written here. Reverse: down.sql.
-- RIGHTS: server only, as 20270502014900. Live proof: test/rls/unpaid-alert-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "UnpaidChoiceAlert" (
    "coach_id" TEXT NOT NULL,
    "asked_at" TIMESTAMP(3) NOT NULL,
    "last_alerted_on" DATE,
    "last_alerted_at" TIMESTAMP(3),
    "notification_id" TEXT,

    CONSTRAINT "UnpaidChoiceAlert_pkey" PRIMARY KEY ("coach_id")
);

ALTER TABLE "UnpaidChoiceAlert" ADD CONSTRAINT "UnpaidChoiceAlert_coach_id_fkey" FOREIGN KEY ("coach_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "UnpaidChoiceAlert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UnpaidChoiceAlert" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "UnpaidChoiceAlert" FROM PUBLIC, anon, authenticated;
CREATE POLICY "p_unpaidchoicealert_service_role_all" ON "UnpaidChoiceAlert"
    AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;
