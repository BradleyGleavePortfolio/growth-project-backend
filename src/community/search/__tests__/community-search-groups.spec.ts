/**
 * COMMUNITY-SEARCH-BE (203-D62): GET /community/workspaces/:id/search?view=groups, the Search page's three
 * groups (S2_c10_search), through the controller with a real CommunitySearchService over fakes. No database:
 * the access rule itself is proved live in test/rls/community-search-groups-rls.spec.ts. Pinned here:
 *   - the query: view=groups is the only new key; kind or cohortId with it, or any other view, is the 400;
 *   - the community's 404 comes first, before any space, person or message is read;
 *   - without view the answer is version 1, unchanged;
 *   - SPACES and PEOPLE match a word of the name the viewer is shown (never a surname a member is not shown);
 *     the viewer is never in PEOPLE; a member never sees a person in a block with her, the coach sees his
 *     whole roster; both come on the first page only;
 *   - MESSAGES carry the words as plain text with the matched ranges, the author named as the chat names them,
 *     and page by an opaque cursor (newest first).
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { AuthedRequest } from '../../../auth/auth-request';
import { CommunitySearchController } from '../community-search.controller';
import { CommunitySearchService } from '../community-search.service';
import { safetyWithBlocks } from '../../../../test/community/safety/safety-test-helpers';

const WS = '11111111-1111-4111-8111-111111111111';
const COACH = 'coach-sam';
const ME = 'client-avery';
const FOOD = '22222222-2222-4222-8222-222222222222';
const EVERYONE = '33333333-3333-4333-8333-333333333333';
const space = (id: string, name: string) => ({
  id,
  workspace_id: WS,
  name,
  kind: 'chat',
  visibility: 'members',
});
const SPACES = [space(EVERYONE, 'Everyone'), space(FOOD, 'Breakfast questions')];
const NAMES = new Map<string, string | null>([
  [COACH, 'Sam Archer'],
  [ME, 'Avery Carter'],
  ['dana', 'Dana Kale'],
  ['gia', 'Gia Grant'],
  ['nameless', null],
]);
const at = (n: number) => `2026-12-01 10:00:0${n}.123456+00`;
const hit = (n: number, over: Record<string, unknown> = {}) => ({
  id: `4444444${n}-4444-4444-8444-444444444444`,
  created_at: new Date(`2026-12-01T10:00:0${n}.123Z`),
  at: at(n),
  space_id: FOOD,
  sender_id: 'dana',
  kind: 'text',
  parent_message_id: null,
  fragment: `a high-protein \u0001breakfast\u0002 ${n}`,
  ...over,
});

// The wire shape the Search page reads (version 2), written out here so this spec pins it on its own.
interface Named {
  id: string;
  name: string;
  isCoach: boolean;
}
interface Groups {
  version: number;
  spaces: Array<{
    id: string;
    name: string;
    kind: string;
    visibility: string;
    memberCount: number;
  }>;
  people: Array<Named & { spaceId: string; spaceName: string }>;
  messages: Array<{
    id: string;
    spaceId: string;
    spaceName: string;
    kind: string;
    author: Named;
    text: string;
    highlights: Array<[number, number]>;
    parentMessageId: string | null;
    createdAt: string;
  }>;
  nextCursor: string | null;
}

function build(
  opts: {
    viewer?: string;
    role?: string;
    canAccess?: boolean;
    blocks?: Array<[string, string]>;
    full?: (space: string | null, person: string) => boolean;
    hits?: ReturnType<typeof hit>[];
  } = {},
) {
  const viewer = opts.viewer ?? ME;
  const access = {
    canAccessWorkspace: jest.fn().mockResolvedValue(opts.canAccess ?? true),
    findWorkspace: jest.fn().mockResolvedValue({ id: WS, coach_id: COACH }),
    isWorkspaceCoach: jest.fn().mockResolvedValue(viewer === COACH),
    listAccessibleCohortIds: jest.fn().mockResolvedValue([]),
    fullNamesFor: jest.fn().mockResolvedValue(opts.full ?? (() => false)),
  };
  const repo = {
    search: jest.fn().mockResolvedValue([]),
    readableSpaces: jest.fn().mockResolvedValue(SPACES),
    memberCount: jest.fn().mockResolvedValue(3),
    peopleOf: jest.fn().mockResolvedValue({
      lists: [
        [COACH, ME, 'dana', 'gia', 'nameless'],
        [COACH, ME, 'dana'],
      ],
      names: NAMES,
    }),
    namesOf: jest.fn().mockResolvedValue(NAMES),
    spaceMessages: jest.fn().mockResolvedValue(opts.hits ?? []),
    // b#1271: the coach's People ask who is in a space only by its link; nobody here joined by link.
    onlyByLink: jest.fn().mockResolvedValue(() => false),
  };
  const service = new CommunitySearchService(
    repo as never,
    access as never,
    { capture: jest.fn() } as never,
    safetyWithBlocks(opts.blocks ?? []),
  );
  const controller = new CommunitySearchController(
    service,
    {} as never,
    access as never,
    {} as never,
  );
  const req = {
    user: { id: viewer, role: opts.role ?? (viewer === COACH ? 'coach' : 'student') },
  } as AuthedRequest;
  const ask = async (q: Record<string, unknown>) =>
    (await controller.query(req, WS, q)) as unknown as Groups;
  return { ask, repo, access };
}

describe('GET .../search?view=groups (COMMUNITY-SEARCH-BE)', () => {
  it.each([
    ['kind with view=groups', { q: 'x', view: 'groups', kind: 'post' }],
    ['cohortId with view=groups', { q: 'x', view: 'groups', cohortId: FOOD }],
    ['another view', { q: 'x', view: 'everything' }],
    ['an empty term', { q: '  ', view: 'groups' }],
  ])('%s is the 400 COMMUNITY_SEARCH_QUERY_INVALID, before anything is read', async (_name, q) => {
    const { ask, repo, access } = build();
    const err = await ask(q).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      error: 'COMMUNITY_SEARCH_QUERY_INVALID',
    });
    expect(access.canAccessWorkspace).not.toHaveBeenCalled();
    expect(repo.readableSpaces).not.toHaveBeenCalled();
  });

  it('someone the community does not open to gets the 404 before any space, person or message is read', async () => {
    const { ask, repo } = build({ canAccess: false });
    await expect(ask({ q: 'breakfast', view: 'groups' })).rejects.toBeInstanceOf(NotFoundException);
    for (const m of [
      'readableSpaces',
      'peopleOf',
      'spaceMessages',
      'memberCount',
      'namesOf',
    ] as const) {
      expect(repo[m]).not.toHaveBeenCalled();
    }
  });

  it('without view the answer is version 1, unchanged (the phone parses it strictly)', async () => {
    const { ask, repo } = build();
    const res = (await ask({ q: 'breakfast' })) as unknown as Record<string, unknown>;
    expect(Object.keys(res).sort()).toEqual([
      'nextCursor',
      'query',
      'results',
      'tookMs',
      'version',
    ]);
    expect(res.version).toBe(1);
    expect(repo.readableSpaces).not.toHaveBeenCalled();
  });

  it('SPACES: a word of the name starts with the term; the readable spaces bound every group', async () => {
    const { ask, repo } = build();
    const res = await ask({ q: 'ques', view: 'groups' });
    expect(res.version).toBe(2);
    expect(res.spaces).toEqual([
      {
        id: FOOD,
        name: 'Breakfast questions',
        kind: 'chat',
        visibility: 'members',
        memberCount: 3,
      },
    ]);
    expect((await ask({ q: 'estions', view: 'groups' })).spaces).toEqual([]);
    expect((await ask({ q: 'BREAKFAST QUES', view: 'groups' })).spaces.map((s) => s.id)).toEqual([
      FOOD,
    ]);
    expect(repo.readableSpaces).toHaveBeenCalledWith(WS, ME, false);
    expect(repo.spaceMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS,
        viewerId: ME,
        spaceIds: [EVERYONE, FOOD],
        term: 'ques',
        cursor: undefined,
      }),
    );
  });

  it.each([
    // [what, viewer, term, blocks, full name rule, expected people]
    [
      'a member finds a person by first name, with the first space they share',
      ME,
      'dan',
      [],
      undefined,
      [{ id: 'dana', name: 'Dana', isCoach: false, spaceId: EVERYONE, spaceName: 'Everyone' }],
    ],
    ['a member never matches a surname she is not shown', ME, 'kale', [], undefined, []],
    [
      'a member matches the full name where #C6-NAMES-EVERYWHERE allows it',
      ME,
      'kale',
      [],
      (_s: string | null, p: string) => p === 'dana',
      [{ id: 'dana', name: 'Dana Kale', isCoach: false, spaceId: EVERYONE, spaceName: 'Everyone' }],
    ],
    [
      'the coach is found and marked',
      ME,
      'sam',
      [],
      undefined,
      [{ id: COACH, name: 'Sam', isCoach: true, spaceId: EVERYONE, spaceName: 'Everyone' }],
    ],
    ['the viewer is never in PEOPLE', ME, 'avery', [], undefined, []],
    ['a member never sees someone she blocked', ME, 'gia', [[ME, 'gia']], undefined, []],
    ['a member never sees someone who blocked her', ME, 'gia', [['gia', ME]], undefined, []],
    [
      'the coach sees his whole roster by full name, a block included',
      COACH,
      'grant',
      [['gia', COACH]],
      undefined,
      [{ id: 'gia', name: 'Gia Grant', isCoach: false, spaceId: EVERYONE, spaceName: 'Everyone' }],
    ],
    [
      'a person with no stored name is never matched (not even as "Member")',
      COACH,
      'member',
      [],
      undefined,
      [],
    ],
  ])('PEOPLE: %s', async (_what, viewer, q, blocks, full, people) => {
    const { ask } = build({ viewer, blocks: blocks as Array<[string, string]>, full });
    expect((await ask({ q, view: 'groups' })).people).toEqual(people);
  });

  // NAME-SOURCE-BE: an address saved as a name is neither found nor shown, to a member or the coach.
  it.each([
    ['a member, by first name', ME, undefined],
    ['a member, by full name', ME, () => true],
    ['the coach', COACH, undefined],
  ])('a person whose saved name is an address, read by %s', async (_what, viewer, full) => {
    const { ask, repo } = build({ viewer, full, hits: [hit(1)] });
    const names = new Map(NAMES).set('dana', 'dana.kale@example.com');
    repo.namesOf.mockResolvedValue(names);
    const { lists } = await repo.peopleOf();
    repo.peopleOf.mockResolvedValue({ lists, names });
    const res = await ask({ q: 'dana', view: 'groups' });
    expect(res.people).toEqual([]);
    expect(res.messages.map((m) => m.author)).toEqual([
      { id: 'dana', name: 'Member', isCoach: false },
    ]);
  });

  it('MESSAGES: plain text with the matched ranges, the author as the chat names them, newest first by cursor', async () => {
    const { ask, repo } = build({
      hits: [hit(3, { sender_id: COACH, space_id: EVERYONE }), hit(2), hit(1)],
    });
    const first = await ask({ q: 'breakfast', view: 'groups', limit: 2 });
    expect(first.messages).toEqual([
      {
        id: hit(3).id,
        spaceId: EVERYONE,
        spaceName: 'Everyone',
        kind: 'text',
        author: { id: COACH, name: 'Sam', isCoach: true },
        text: 'a high-protein breakfast 3',
        highlights: [[15, 24]],
        parentMessageId: null,
        createdAt: '2026-12-01T10:00:03.123Z',
      },
      {
        id: hit(2).id,
        spaceId: FOOD,
        spaceName: 'Breakfast questions',
        kind: 'text',
        author: { id: 'dana', name: 'Dana', isCoach: false },
        text: 'a high-protein breakfast 2',
        highlights: [[15, 24]],
        parentMessageId: null,
        createdAt: '2026-12-01T10:00:02.123Z',
      },
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(repo.spaceMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 3, cursor: undefined }),
    );

    repo.spaceMessages.mockResolvedValueOnce([hit(1)]);
    const next = await ask({ q: 'breakfast', view: 'groups', limit: 2, cursor: first.nextCursor });
    // The cursor carries the last row's time to the microsecond and its id.
    expect(repo.spaceMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { at: at(2), id: hit(2).id } }),
    );
    expect(next).toMatchObject({ spaces: [], people: [], nextCursor: null });
    expect(next.messages.map((m) => m.id)).toEqual([hit(1).id]);
  });

  it('MESSAGES: every highlight range is exactly a marked word, the markers never reach the text', async () => {
    const { ask } = build({
      hits: [
        hit(1, { fragment: 'emoji \u{1F373} \u0001Breakfasts\u0002 and \u0001breakfast\u0002' }),
      ],
    });
    const [m] = (await ask({ q: 'breakfast', view: 'groups' })).messages;
    expect(m!.text).toBe('emoji \u{1F373} Breakfasts and breakfast');
    expect(m!.highlights.map(([s, e]) => m!.text.slice(s, e))).toEqual(['Breakfasts', 'breakfast']);
    expect([...m!.text].filter((c) => c === '\u0001' || c === '\u0002')).toEqual([]);
  });

  it('a cursor whose time is not a Postgres time reads as the first page (it is never cast)', async () => {
    const { ask, repo } = build();
    for (const at of ['2026', 'tomorrow', "2026-12-01 10:00:00+00'; --"]) {
      const forged = Buffer.from(`${at}|${hit(1).id}`, 'utf8').toString('base64url');
      await ask({ q: 'breakfast', view: 'groups', cursor: forged });
      expect(repo.spaceMessages).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: undefined }),
      );
    }
  });

  it('a cursor that is not ours reads as the first page', async () => {
    const { ask, repo } = build();
    const res = await ask({ q: 'breakfast', view: 'groups', cursor: 'not-a-cursor' });
    expect(repo.spaceMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: undefined }),
    );
    expect(res.spaces.map((s) => s.id)).toEqual([FOOD]);
  });
});
