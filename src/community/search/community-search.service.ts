import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { User } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service';
import { CommunityAccessService } from '../community-access.service';
import { COMMUNITY_TELEMETRY_EVENTS } from '../community-events';
import { memberName } from '../member-display-name';
import {
  CommunitySearchRepository,
  type SearchSpace,
  type SpaceMessageHit,
} from './community-search.repository';
import {
  type SearchGroupsResponse,
  type SearchQuery,
  type SearchResponse,
  type SearchResultRow,
  SEARCH_GROUP_MAX,
  SearchGroupsResponseSchema,
  SearchResponseSchema,
  resolveConfiguredPageSize,
} from './community-search.dto';
import { CommunitySafetyService } from '../safety/community-safety.service';

const NOT_FOUND = {
  error: 'not_found',
  code: 'community.search.not_found',
} as const;

interface DecodedCursor {
  rank: number;
  createdAt: Date;
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A Postgres timestamptz as text (the groups cursor): only this shape is ever cast back.
const PG_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

/** COMMUNITY-SEARCH-BE: true when a word of `name` starts with `term` (case ignored; a term of several words
 * matches them in order). Names only: a surname the viewer is not shown is never matched (memberName first). */
export function namedBy(name: string, term: string): boolean {
  const words = (t: string) => ` ${t.trim().toLowerCase().split(/\s+/).join(' ')}`;
  return words(name).includes(words(term));
}

/** COMMUNITY-SEARCH-BE: a ts_headline fragment (each match between chr(1) and chr(2)) as plain text and the
 * [start, end) ranges of the matches in it, in UTF-16 code units. */
export function fragmentText(fragment: string): {
  text: string;
  highlights: Array<[number, number]>;
} {
  let text = '';
  let start = -1;
  const highlights: Array<[number, number]> = [];
  for (const ch of fragment) {
    if (ch === '\u0001') start = text.length;
    else if (ch !== '\u0002') text += ch;
    else if (start >= 0 && text.length > start) highlights.push([start, text.length]);
  }
  return { text, highlights };
}

const groupsCursor = (r: Pick<SpaceMessageHit, 'at' | 'id'>) =>
  Buffer.from(`${r.at}|${r.id}`, 'utf8').toString('base64url');

function decodeGroupsCursor(cursor: string): { at: string; id: string } | undefined {
  const [at, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  return at && id && extra === undefined && PG_TIME.test(at) && UUID.test(id)
    ? { at, id }
    : undefined;
}

/**
 * v3-4 community search (read surface).
 *
 * A member searches posts / classroom lessons / voice-note transcripts / events
 * across a workspace; results respect ALL existing visibility rules (workspace
 * membership, cohort membership, role allowlist, soft-delete) — enforced
 * DB-side in the repository so a hidden row can never become a cursor token
 * (the same doctrine the challenges leaderboard uses). The response carries
 * ids + a PII-stripped, body-free excerpt only — NEVER a body, transcript, or
 * any wearable metric value (brief §audit guarantees).
 *
 * TENANCY: the app runs as service_role (BYPASSRLS); a non-member of the
 * workspace is rejected 404 BEFORE any search runs (existence of the workspace
 * is never leaked — cross-tenant reads resolve to NotFound, never 403, matching
 * the classroom / voice read surfaces; PR #399 F2). The migration RLS policies
 * are defence-in-depth.
 */
@Injectable()
export class CommunitySearchService {
  private readonly logger = new Logger(CommunitySearchService.name);

  constructor(
    private readonly repo: CommunitySearchRepository,
    private readonly access: CommunityAccessService,
    private readonly analytics: AnalyticsService,
    private readonly safety: CommunitySafetyService,
  ) {}

  async search(
    user: Pick<User, 'id' | 'role'>,
    workspaceId: string,
    query: SearchQuery,
  ): Promise<SearchResponse> {
    const startedAt = Date.now();

    // (1) Workspace membership gate FIRST — reject non-members before any
    // search executes so a cross-tenant term never even runs.
    const canAccess = await this.access.canAccessWorkspace(workspaceId, user);
    if (!canAccess) {
      // 404 (not 403): a cross-tenant caller must never learn the workspace
      // exists. Mirrors community-classroom / community-voice read surfaces.
      throw new NotFoundException(NOT_FOUND);
    }

    const isCoach =
      user.role === 'owner' || (await this.access.isWorkspaceCoach(workspaceId, user.id));

    // A non-coach's visible cohorts (plus the workspace hall, cohort_id NULL)
    // are resolved here and pushed DB-side — never post-filtered.
    const accessibleCohortIds = isCoach
      ? []
      : (await this.access.listAccessibleCohortIds(workspaceId, user.id)).filter(
          (c): c is string => c !== null,
        );

    // If the caller asked to filter by a specific cohort they cannot see,
    // short-circuit to empty rather than leak that the cohort exists.
    if (query.cohortId && !isCoach && !accessibleCohortIds.includes(query.cohortId)) {
      return this.emptyResponse(query.q, startedAt);
    }

    // Page size: the explicit ?limit (already Zod-capped at SEARCH_PAGE_SIZE_MAX)
    // when supplied, else the configured default (also clamped to the max).
    const pageSize = query.limit ?? resolveConfiguredPageSize();

    const cursor = query.cursor ? this.decodeCursor(query.cursor) : undefined;

    const rows = await this.repo.search({
      workspaceId,
      role: user.role,
      isCoach,
      accessibleCohortIds,
      term: query.q,
      kind: query.kind,
      cohortId: query.cohortId,
      limit: pageSize + 1, // fetch one extra to compute nextCursor
      cursor,
    });

    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;

    // Apple 1.2: hide rows authored by anyone in a block relation with the
    // caller, either direction (two-way). Filtered
    // after the cursor page is cut (the cursor stays on the unfiltered page).
    // #168-4: and rows by an author banned from this community.
    const visibleRows = await this.safety.filterBlocked(
      user.id,
      pageRows,
      (r) => r.author_id,
      (r) => [workspaceId, r.cohort_id],
    );
    const results: SearchResultRow[] = visibleRows.map((r) => ({
      id: r.id,
      kind: r.kind,
      targetId: r.target_id,
      cohortId: r.cohort_id,
      authorId: r.author_id,
      excerpt: r.excerpt,
      createdAt: r.created_at.toISOString(),
    }));

    const nextCursor =
      hasMore && pageRows.length > 0
        ? this.encodeCursor({
            rank: pageRows[pageRows.length - 1]!.rank,
            createdAt: pageRows[pageRows.length - 1]!.created_at,
            id: pageRows[pageRows.length - 1]!.id,
          })
        : null;

    const tookMs = Date.now() - startedAt;

    // Telemetry — PII-stripped: never the raw term, only its length + result
    // count + latency. The pinned event-name test pins this string (R78).
    if (process.env.FEATURE_COMMUNITY_TELEMETRY === 'true') {
      this.analytics.capture(user.id, COMMUNITY_TELEMETRY_EVENTS.searchQueryIssued, {
        workspace_id: workspaceId,
        term_length: query.q.length,
        kind: query.kind ?? null,
        result_count: results.length,
        took_ms: tookMs,
      });
    }

    // Structured log — counts + metadata ONLY, never the term or row text.
    this.logger.log({
      event: 'community_search_query',
      workspace_id: workspaceId,
      user_id: user.id,
      term_length: query.q.length,
      kind: query.kind ?? null,
      result_count: results.length,
      took_ms: tookMs,
    });

    return SearchResponseSchema.parse({
      version: 1,
      query: query.q,
      results,
      nextCursor,
      tookMs,
    });
  }

  /**
   * COMMUNITY-SEARCH-BE (view=groups): the Search page's three groups, every row one the person may read now.
   * The community's 404 comes first, as for version 1. The spaces she reads now (readableSpaces: the access rule,
   * less the spaces she left) bound all three groups. SPACES: those whose name has a word starting with the term.
   * PEOPLE: the people of those spaces now (the member list's rule), never the viewer; a member never sees a
   * person in a block with her (the member list), the coach sees his whole roster; matched on the name the viewer
   * is shown (the coach: his roster's names, b#1271; a member: first names unless #C6-NAMES-EVERYWHERE allows the
   * full name). MESSAGES: the live query (spaceMessagesSql), names as the space chat shows them. Spaces and
   * people come on the first page only.
   */
  async searchGroups(
    user: Pick<User, 'id' | 'role'>,
    workspaceId: string,
    query: SearchQuery,
  ): Promise<SearchGroupsResponse> {
    const startedAt = Date.now();
    if (!(await this.access.canAccessWorkspace(workspaceId, user)))
      throw new NotFoundException(NOT_FOUND);
    const coachId = (await this.access.findWorkspace(workspaceId))?.coach_id ?? null;
    const everySpace = user.role === 'owner' || coachId === user.id;
    const spaces = await this.repo.readableSpaces(workspaceId, user.id, everySpace);
    const cursor = query.cursor ? decodeGroupsCursor(query.cursor) : undefined;
    const limit = query.limit ?? resolveConfiguredPageSize();
    const rows = await this.repo.spaceMessages({
      workspaceId,
      viewerId: user.id,
      spaceIds: spaces.map((s) => s.id),
      term: query.q,
      limit: limit + 1,
      cursor,
    });
    const page = rows.slice(0, limit);
    const [spaceHits, people, messages] = await Promise.all([
      cursor ? [] : this.spaceHits(spaces, query.q),
      cursor ? [] : this.peopleHits(user.id, workspaceId, everySpace, coachId, spaces, query.q),
      this.messageRows(user.id, workspaceId, coachId, spaces, page),
    ]);
    const tookMs = Date.now() - startedAt;
    this.logger.log({
      event: 'community_search_query',
      view: 'groups',
      workspace_id: workspaceId,
      user_id: user.id,
      term_length: query.q.length,
      result_count: spaceHits.length + people.length + messages.length,
      took_ms: tookMs,
    });
    return SearchGroupsResponseSchema.parse({
      version: 2,
      query: query.q,
      spaces: spaceHits,
      people,
      messages,
      nextCursor: rows.length > limit ? groupsCursor(page[page.length - 1]!) : null,
      tookMs,
    });
  }

  private async spaceHits(
    spaces: SearchSpace[],
    term: string,
  ): Promise<SearchGroupsResponse['spaces']> {
    const hits = spaces.filter((s) => namedBy(s.name, term)).slice(0, SEARCH_GROUP_MAX);
    const counts = await Promise.all(hits.map((s) => this.repo.memberCount(s)));
    return hits.map((s, i) => ({
      id: s.id,
      name: s.name,
      kind: s.kind as 'chat' | 'announcement',
      visibility: s.visibility,
      memberCount: counts[i]!,
    }));
  }

  private async peopleHits(
    viewerId: string,
    workspaceId: string,
    everySpace: boolean,
    coachId: string | null,
    spaces: SearchSpace[],
    term: string,
  ): Promise<SearchGroupsResponse['people']> {
    const { lists, names } = await this.repo.peopleOf(spaces);
    const hidden = everySpace ? new Set<string>() : await this.safety.hiddenFromViewer(viewerId);
    const firstSpace = new Map<string, SearchSpace>();
    lists.forEach((ids, i) =>
      ids.forEach((id) => firstSpace.has(id) || firstSpace.set(id, spaces[i]!)),
    );
    const ids = [...firstSpace.keys()].filter(
      (id) => id !== viewerId && !hidden.has(id) && names.get(id)?.trim(),
    );
    // LO B1 = LS B1 (b#1271): the coach's and the owner's roster names a person in a space only by its link by first name.
    const pairs = lists.flatMap((list, i) => list.map((id) => [spaces[i]!.id, id] as const));
    const byLink = everySpace ? await this.repo.onlyByLink(viewerId, pairs) : () => false;
    const linkOnly = new Set(pairs.filter((p) => byLink(...p)).map(([, id]) => id));
    const full = everySpace
      ? (_: string | null, id: string) => linkOnly.size >= 0 || !linkOnly.has(id)
      : await this.access.fullNamesFor(
          viewerId,
          workspaceId,
          ids.map((id) => [null, id] as const),
        );
    return ids
      .map((id) => ({
        id,
        name: memberName(names.get(id), full(null, id)),
        isCoach: id === coachId,
        spaceId: firstSpace.get(id)!.id,
        spaceName: firstSpace.get(id)!.name,
      }))
      .filter((p) => namedBy(p.name, term))
      .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
      .slice(0, SEARCH_GROUP_MAX);
  }

  private async messageRows(
    viewerId: string,
    workspaceId: string,
    coachId: string | null,
    spaces: SearchSpace[],
    page: SpaceMessageHit[],
  ): Promise<SearchGroupsResponse['messages']> {
    const pairs = page.map((r) => [r.space_id, r.sender_id] as const);
    const [names, full] = await Promise.all([
      this.repo.namesOf([...new Set(page.map((r) => r.sender_id))]),
      this.access.fullNamesFor(viewerId, workspaceId, pairs),
    ]);
    const spaceName = new Map(spaces.map((s) => [s.id, s.name]));
    return page.map((r) => ({
      id: r.id,
      spaceId: r.space_id,
      spaceName: spaceName.get(r.space_id) ?? '',
      kind: r.kind as SearchGroupsResponse['messages'][number]['kind'],
      author: {
        id: r.sender_id,
        name: memberName(names.get(r.sender_id), full(r.space_id, r.sender_id)),
        isCoach: r.sender_id === coachId,
      },
      ...fragmentText(r.fragment),
      parentMessageId: r.parent_message_id,
      createdAt: r.created_at.toISOString(),
    }));
  }

  private emptyResponse(term: string, startedAt: number): SearchResponse {
    return SearchResponseSchema.parse({
      version: 1,
      query: term,
      results: [],
      nextCursor: null,
      tookMs: Date.now() - startedAt,
    });
  }

  /** Encode the keyset cursor as base64url(rank|createdAtIso|id). */
  private encodeCursor(c: DecodedCursor): string {
    const raw = `${c.rank}|${c.createdAt.toISOString()}|${c.id}`;
    return Buffer.from(raw, 'utf8').toString('base64url');
  }

  /** Decode + validate a cursor; an unparseable cursor degrades to page 1. */
  private decodeCursor(cursor: string): DecodedCursor | undefined {
    try {
      const raw = Buffer.from(cursor, 'base64url').toString('utf8');
      const [rankStr, createdAtIso, id] = raw.split('|');
      const rank = Number(rankStr);
      const createdAt = new Date(createdAtIso ?? '');
      if (!Number.isFinite(rank) || Number.isNaN(createdAt.getTime()) || !id) {
        return undefined;
      }
      return { rank, createdAt, id };
    } catch {
      return undefined;
    }
  }
}
