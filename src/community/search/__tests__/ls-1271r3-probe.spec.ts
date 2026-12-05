/**
 * LS-1271R3 lens probe (CI lane only, never merged): CommunitySearchService.peopleHits over fakes, with a
 * repository double whose onlyByLink answers for chosen [space, person] pairs. Green at the reviewed head; red
 * when peopleHits ignores onlyByLink.
 */
import type { AuthedRequest } from '../../../auth/auth-request';
import { CommunitySearchController } from '../community-search.controller';
import { CommunitySearchService } from '../community-search.service';
import { safetyWithBlocks } from '../../../../test/community/safety/safety-test-helpers';

const WS = '11111111-1111-4111-8111-111111111111';
const COACH = 'coach-sam';
const OPEN = '22222222-2222-4222-8222-222222222222';
const CLOSED = '33333333-3333-4333-8333-333333333333';
const space = (id: string, name: string, visibility: string) => ({
  id,
  workspace_id: WS,
  name,
  kind: 'chat',
  visibility,
});
const SPACES = [space(CLOSED, 'Everyone', 'members'), space(OPEN, 'Open door', 'public')];
const NAMES = new Map<string, string | null>([
  [COACH, 'Sam Archer'],
  ['client', 'Avery Carter'],
  ['joiner', 'Gia Grant'],
  ['both', 'Dana Kale'],
]);
// 'joiner' is in the open space only by its link; 'both' is in the closed space and, by link, in the open one.
const LINK_ONLY = new Set([`${OPEN}:joiner`, `${OPEN}:both`]);

function build(viewer: string, role: string) {
  const access = {
    canAccessWorkspace: jest.fn().mockResolvedValue(true),
    findWorkspace: jest.fn().mockResolvedValue({ id: WS, coach_id: COACH }),
    fullNamesFor: jest.fn().mockResolvedValue(() => false),
  };
  const onlyByLink = jest
    .fn()
    .mockImplementation((_viewer: string, pairs: ReadonlyArray<readonly [string, string]>) => {
      const asked = new Set(pairs.map(([s, p]) => `${s}:${p}`));
      return Promise.resolve(
        (s: string | null, p: string) => asked.has(`${s}:${p}`) && LINK_ONLY.has(`${s}:${p}`),
      );
    });
  const repo = {
    readableSpaces: jest.fn().mockResolvedValue(SPACES),
    memberCount: jest.fn().mockResolvedValue(3),
    peopleOf: jest.fn().mockResolvedValue({
      lists: [
        [COACH, 'client', 'both'],
        [COACH, 'client', 'joiner', 'both'],
      ],
      names: NAMES,
    }),
    namesOf: jest.fn().mockResolvedValue(NAMES),
    spaceMessages: jest.fn().mockResolvedValue([]),
    onlyByLink,
  };
  const service = new CommunitySearchService(
    repo as never,
    access as never,
    { capture: jest.fn() } as never,
    safetyWithBlocks([]),
  );
  const controller = new CommunitySearchController(
    service,
    {} as never,
    access as never,
    {} as never,
  );
  const req = { user: { id: viewer, role } } as AuthedRequest;
  const people = async (q: string) => {
    const out = (await controller.query(req, WS, { q, view: 'groups' })) as unknown as {
      people: Array<{ id: string; name: string }>;
    };
    return out.people.map((p) => `${p.id}=${p.name}`);
  };
  return { people, onlyByLink, access };
}

describe('LS-1271R3 probe: Search People names a link-only person by the shown name', () => {
  it.each([
    ['the coach', COACH, 'coach'],
    ['the platform owner', 'owner-1', 'owner'],
  ])(
    '%s: first name shown, surname finds nobody, one onlyByLink call',
    async (_n, viewer, role) => {
      const { people, onlyByLink } = build(viewer, role);
      expect(await people('gia')).toEqual(['joiner=Gia']);
      expect(await people('grant')).toEqual([]);
      expect(onlyByLink).toHaveBeenCalledTimes(2);
      const [asker, pairs] = onlyByLink.mock.calls[0] as [string, Array<[string, string]>];
      expect(asker).toBe(viewer);
      expect(pairs).toHaveLength(7);
    },
  );

  it.each([
    ['the coach', COACH, 'coach'],
    ['the platform owner', 'owner-1', 'owner'],
  ])('%s: a client keeps the full name and is found by surname', async (_n, viewer, role) => {
    const { people } = build(viewer, role);
    expect(await people('carter')).toEqual(['client=Avery Carter']);
    expect(await people('avery')).toEqual(['client=Avery Carter']);
  });

  it('a person link-only in one listed space and a member of another is shown by first name', async () => {
    const { people } = build(COACH, 'coach');
    expect(await people('dana')).toEqual(['both=Dana']);
    expect(await people('kale')).toEqual([]);
  });

  it('a member: onlyByLink is not asked; first names by fullNamesFor', async () => {
    const { people, onlyByLink, access } = build('client', 'student');
    expect(await people('gia')).toEqual(['joiner=Gia']);
    expect(await people('grant')).toEqual([]);
    expect(onlyByLink).not.toHaveBeenCalled();
    expect(access.fullNamesFor).toHaveBeenCalled();
  });
});
