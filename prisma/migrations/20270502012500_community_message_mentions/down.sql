-- Down for 20270502012500_community_message_mentions (COMMUNITY-MENTIONS-BE). Drops whom each space message names:
-- messages keep their words; the answers then carry no mentions and Activity's Mentions filter is empty.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "community_message_mentions";

COMMIT;
