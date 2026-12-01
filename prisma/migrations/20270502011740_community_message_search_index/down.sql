-- COMMUNITY-SEARCH-BE: reverses 20270502011740 (the partial text index on community_messages and its partitions).
DROP INDEX IF EXISTS "community_messages_space_body_search_idx";
