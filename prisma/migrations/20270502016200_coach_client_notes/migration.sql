-- 20270502016200_coach_client_notes (CALL-PAGE; owner #CABO-E52): a coach's private notes on one client, for the page
-- before the call. Adds one table and nothing else: no row is read or written here. Reverse: down.sql.
--
-- Row rules (RLS enabled and forced; anon has no table access):
--   * the writer alone reads a note, and only while the client is theirs (app.is_current_coach_of): after a move the
--     old coach reads nothing and the new coach never reads the old coach's notes;
--   * the client has no policy: a client never reads that a note exists;
--   * no API role writes: the server writes through its service-role connection behind the roster gate.
-- Live proof: test/rls/call-page-rls.spec.ts (rls-live-tests).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "CoachClientNote" (
    "id" TEXT NOT NULL,
    "coach_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "agreed" BOOLEAN NOT NULL DEFAULT false,
    "written_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CoachClientNote_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CoachClientNote_body_length" CHECK (char_length("body") BETWEEN 1 AND 2000)
);

CREATE INDEX "CoachClientNote_coach_id_client_id_written_at_idx" ON "CoachClientNote"("coach_id", "client_id", "written_at");
CREATE INDEX "CoachClientNote_client_id_idx" ON "CoachClientNote"("client_id");

ALTER TABLE "CoachClientNote" ADD CONSTRAINT "CoachClientNote_coach_id_fkey" FOREIGN KEY ("coach_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CoachClientNote" ADD CONSTRAINT "CoachClientNote_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CoachClientNote" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CoachClientNote" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "CoachClientNote" FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE "CoachClientNote" TO authenticated;

CREATE POLICY "CoachClientNote_writer_select" ON "CoachClientNote" FOR SELECT TO authenticated
  USING ("coach_id" = app.current_user_id() AND app.is_current_coach_of("client_id"));
CREATE POLICY "p_coachclientnote_service_role_all" ON "CoachClientNote"
  AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;
