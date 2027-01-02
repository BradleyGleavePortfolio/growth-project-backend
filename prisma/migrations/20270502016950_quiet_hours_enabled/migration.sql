-- 20270502016950_quiet_hours_enabled (QUIET-ZERO, owner #DYN-E121): nobody has quiet hours unless they picked them.
--
-- NotificationPreferences.quiet_hours_enabled: true only when the person picked quiet hours in the app. The stored
-- quiet_hours_start "22:00" and quiet_hours_end "06:00" are column defaults that nobody chose, so they count only next to
-- a true. Additive only: one column with a constant default (no table rewrite, no backfill, no data change), so every
-- existing and new account starts at no. The server before neither reads nor writes it and works unchanged beside it.
-- No RLS change: the table keeps its existing row-level policies, which cover every column.
-- Reverse: down.sql.

SET lock_timeout = '5s';

ALTER TABLE "NotificationPreferences" ADD COLUMN IF NOT EXISTS "quiet_hours_enabled" BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;
