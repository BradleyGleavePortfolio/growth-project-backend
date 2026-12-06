/**
 * LS-1285 B1 (B-TEST, red at 2e295142): the preview names a client in full when the client has no row in the space.
 *
 * A space open to all of the coach's clients ("clients", and "package" the same way) needs no membership row
 * (app.community_can_access: m.id IS NULL), and it is the one kind of space where people read full names
 * (FULL_NAME_VISIBILITY). The coach can make that space public afterwards (PATCH: UpdateCohortDto takes
 * `visibility`), mint its link and share it. His old posts stay, and they name his clients in full. The preview's
 * name list is the space's membership rows only (CommunityPublicPreviewService.peopleNames), so those clients are
 * not on it: a full name typed plain stays, and "@First Last" keeps the last name ("a member Nair").
 *
 * The double below answers Prisma reads from three small in-memory lists (the community's people, the space's rows,
 * the coach's posts), so a fix may read the names from any of them. Raw SQL other than the link lookup answers no
 * rows. The live proof belongs beside test/rls/community-public-preview-rls.spec.ts in the fix round.
 */
import { JwksVerifierService } from '../../../src/auth/jwks.service';
import {
  A_MEMBER,
  CommunityPublicPreviewService,
} from '../../../src/community/public-spaces/community-public-preview.service';
import { renderSpaceLanding } from '../../../src/invite-landing/space-landing.html';
import { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const TOKEN = 'Tok_en-0123456789abcde';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const SPACE = {
  id: '00000000-0000-4000-8000-0000000000b1',
  workspace_id: WORKSPACE,
  name: 'Everyone',
  description: null,
  coach_id: 'coach-1',
};

type Person = { id: string; name: string; coach_id: string | null };
const COACH: Person = { id: 'coach-1', name: 'Sam Rivera', coach_id: null };
/** The coach's own client: read the space while it was open to his clients, so never had a row in it. */
const CLIENT: Person = { id: 'client-1', name: 'Priya Nair', coach_id: 'coach-1' };
/** Joined by the link after the space became public: has a row. */
const JOINER: Person = { id: 'joiner-1', name: 'Alex Kim', coach_id: null };
const PEOPLE = [COACH, CLIENT, JOINER];
const ROWS = [
  {
    workspace_id: WORKSPACE,
    cohort_id: SPACE.id,
    user_id: JOINER.id,
    status: 'active',
    role: 'student',
    user: JOINER,
  },
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A small reading of a Prisma `where`: equality, { not }, { in }, OR, AND, NOT and a to-one relation. */
function matches(row: Record<string, unknown>, where: unknown): boolean {
  if (!isRecord(where)) return true;
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return Array.isArray(want) && want.some((w) => matches(row, w));
    if (key === 'AND')
      return Array.isArray(want) ? want.every((w) => matches(row, w)) : matches(row, want);
    if (key === 'NOT') return !matches(row, want);
    const have = row[key];
    if (!isRecord(want)) return have === want;
    if ('not' in want) return have !== want.not;
    if ('in' in want) return Array.isArray(want.in) && want.in.includes(have);
    return isRecord(have) ? matches(have, want) : true;
  });
}

function serviceOver(posts: string[]): CommunityPublicPreviewService {
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [SPACE] : [],
    user: {
      findUniqueOrThrow: async () => ({ name: COACH.name, profile: null, coach_profile: null }),
      findUnique: async () => null,
      findMany: async (args?: { where?: unknown }) => PEOPLE.filter((p) => matches(p, args?.where)),
    },
    communityMembership: {
      findMany: async (args?: { where?: unknown }) => ROWS.filter((r) => matches(r, args?.where)),
    },
    communityMessage: {
      findMany: async () =>
        posts.map((body, i) => ({
          id: `00000000-0000-4000-8000-00000000000${i}`,
          body,
          created_at: new Date(Date.UTC(2026, 10, 1, 7, i)),
        })),
    },
    communitySpaceRead: { findMany: async () => [] },
  });
  return new CommunityPublicPreviewService(prisma, stub<JwksVerifierService>({}));
}

const LINKS = {
  token: TOKEN,
  app_store_url: 'https://example.test/ios',
  play_store_url: 'https://example.test/android',
  android_package: 'com.growthproject.app',
  platform: 'ios' as const,
  nonce: 'n',
};

describe('LS-1285 B1: a space made public after it was open to the coach’s clients', () => {
  it('control: a person with a row in the space reads "a member"', async () => {
    const view = await serviceOver(['Welcome Alex Kim, glad you found us.']).find(TOKEN);
    expect(view?.posts[0].text).toBe(`Welcome ${A_MEMBER}, glad you found us.`);
  });

  it.each([
    ['a full name typed plain', 'Huge week for Priya Nair: a 100 kg squat.'],
    ['a mention by full name', 'Huge week for @Priya Nair: a 100 kg squat.'],
  ])(
    'the preview never names a client of the coach who has no row in the space (%s)',
    async (_case, post) => {
      const view = await serviceOver([post]).find(TOKEN);
      expect(view).not.toBeNull();
      if (!view) return;
      expect(view.posts[0].text).not.toContain('Nair');
      expect(JSON.stringify(view)).not.toContain('Nair');
      expect(renderSpaceLanding(view, LINKS)).not.toContain('Nair');
    },
  );
});
