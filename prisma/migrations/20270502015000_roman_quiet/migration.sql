-- 20270502015000_roman_quiet (ROMAN-QUIET-BE, owner #DYN-E75 of 2026-12-26: a safety reply stays between the client and
-- Roman, and what is stored about one is deleted for good).
--
--   CoachAlert    the alerts of the three kinds Roman had are deleted; a rule refuses new ones.
--   Notification  the inbox rows of those alerts are deleted (payload.alertType).
--   PushOutbox    their pushes that still wait, or are on the way out, are deleted (context.safetyAlert). One that was
--                 sent or dropped is left alone: the server takes it out itself after 30 days.
--   AuditLog      the rows 'roman.safety_route' are deleted: a one-time exception to the rule that this log is only
--                 added to. A trigger refuses new ones with a message that names nobody. A check would put the row, and
--                 with it the client's id, into the error; and an insert that is swallowed without an error makes the
--                 database engine of a server that still runs the old code panic, a long error line for each reply. That
--                 server catches the refusal, and its reply goes out.
--   RomanMessage  the line that the coach was told is cut out of Roman's stored replies in the three places it was ever
--                 put. Nothing else in a reply changes, and no message of a client is touched.
--
-- Rows and line cannot be brought back. The rules stand before the new server answers: the release runs this first.
-- An alert that is being written while this runs is waited for and deleted; one that comes later is refused, and the
-- old server then sends its reply without the line. lock_timeout and statement_timeout keep live traffic from waiting.
-- row_security = off: stop with an error, never skip rows, if this role may not see them all.
-- Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

ALTER TABLE "CoachAlert"
  ADD CONSTRAINT "CoachAlert_alert_type_check"
  CHECK ("alert_type" NOT IN ('roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply')) NOT VALID;

DELETE FROM "CoachAlert"
WHERE "alert_type" IN ('roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply');

ALTER TABLE "CoachAlert" VALIDATE CONSTRAINT "CoachAlert_alert_type_check";

DELETE FROM "Notification"
WHERE "payload"->>'alertType' IN ('roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply');

DELETE FROM "PushOutbox"
WHERE "status" IN ('pending', 'sending')
  AND "context"->>'safetyAlert' IN ('roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply');

CREATE FUNCTION "audit_log_skip_roman_safety_route"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN RAISE EXCEPTION 'a safety reply of Roman is not logged'; END $$;

REVOKE ALL ON FUNCTION "audit_log_skip_roman_safety_route"() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION "audit_log_skip_roman_safety_route"() IS
  'ROMAN-QUIET-BE: nothing is written about a safety reply of Roman.';

CREATE TRIGGER "AuditLog_skip_roman_safety_route"
  BEFORE INSERT ON "AuditLog"
  FOR EACH ROW WHEN (NEW."action" = 'roman.safety_route')
  EXECUTE FUNCTION "audit_log_skip_roman_safety_route"();

DELETE FROM "AuditLog" WHERE "action" = 'roman.safety_route';

-- At the very end, after a space (a fixed reply) or a blank line (an answer of the model).
UPDATE "RomanMessage"
SET "content" = regexp_replace("content", '( |\n\n)We''ve let your coach know so they can check in with you\.$', '')
WHERE "role" = 'roman'
  AND "content" LIKE '%We''ve let your coach know so they can check in with you.';

-- In the middle of the fixed text about eating concerns.
UPDATE "RomanMessage"
SET "content" = replace(
  "content",
  ' We''ve let your coach know so they can check in with you. A physician, or a qualified professional who works with eating concerns,',
  ' A physician, or a qualified professional who works with eating concerns,'
)
WHERE "role" = 'roman'
  AND "content" LIKE '%We''ve let your coach know so they can check in with you. A physician, or a qualified professional%';

COMMIT;
