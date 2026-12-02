-- COMMUNITY-SEARCH-BE (203-D62): the text index behind GET /community/workspaces/:id/search?view=groups, the
-- Search page's MESSAGES. The search is a live query on community_messages (spaceMessagesSql); this index only
-- makes it fast.
--
-- PREFLIGHT §8 (the search index never stores message bodies): nothing is copied to another table. The index is
-- derived from the row and changes with it: an edit re-derives it; an author's delete (deleted_at set) and a
-- coach's removal (body null) take the row out; the account deletion scrub empties it. It is partial: only live
-- space chat messages (scope 'cohort', not deleted, not a post comment), so DM words, deleted words and post
-- comments never enter it. Its expression and predicates are the query's, so the planner uses it.
--
-- community_messages is partitioned: Postgres builds the index on every partition (and on partitions made later)
-- and holds a SHARE lock while it builds (writes to community_messages wait, reads go on); CONCURRENTLY is not
-- possible on a partitioned table. At v1 size the build takes moments.
CREATE INDEX IF NOT EXISTS "community_messages_space_body_search_idx"
  ON "community_messages" USING GIN (to_tsvector('english', COALESCE("body", '')))
  WHERE "scope" = 'cohort' AND "deleted_at" IS NULL AND "plan_context_type" IS NULL;
