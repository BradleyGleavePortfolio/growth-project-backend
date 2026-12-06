/**
 * LS-1285-2 B1 (B-TEST, red at bb0da5df): after "@", part of a surname still reaches a stranger.
 *
 * OPERATOR RULING 7453251120 item 3: "@" plus a name swaps the whole name the coach typed ("a member", never
 * "a member Nair"). At bb0da5df the "@" rule takes the capitalised words that follow, each joined by blank space
 * only, and a listed name matched after "@" ends the swap at the listed words. So the surname stays when the coach
 * types a middle initial with its full stop, a second surname after a listed name, a particle such as "de la", a
 * surname in lower case, or a script with no capitals.
 *
 * Each row goes through the real find() and the real page. The double reads a Prisma `where` the way the database
 * does for the filters the list uses (equality, not, in, OR, AND, NOT, some) and finds nobody through a filter it
 * does not know, so a fix may read the names any way it likes.
 */
import { JwksVerifierService } from '../../../src/auth/jwks.service';
import { CommunityPublicPreviewService } from '../../../src/community/public-spaces/community-public-preview.service';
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
const COACH = { id: 'coach-1', name: 'Sam Rivera' };

/** A person as the database holds them for the list's reads. `client` = the coach's own client, no row needed. */
function person(id: string, name: string, client: boolean) {
  return {
    id,
    name,
    coach_id: client ? COACH.id : null,
    community_memberships: [] as Record<string, unknown>[],
    purchases_as_client: [] as Record<string, unknown>[],
    community_messages_sent: [] as Record<string, unknown>[],
    community_responses: [] as Record<string, unknown>[],
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

function matches(row: Record<string, unknown>, where: unknown): boolean {
  if (!isRecord(where)) return true;
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return Array.isArray(want) && want.some((w) => matches(row, w));
    if (key === 'AND')
      return Array.isArray(want) ? want.every((w) => matches(row, w)) : matches(row, want);
    if (key === 'NOT') return !matches(row, want);
    const have = row[key];
    if (!isRecord(want)) return have === want;
    if (Array.isArray(have)) {
      const list = have as Record<string, unknown>[];
      return 'some' in want ? list.some((x) => matches(x, want.some)) : false;
    }
    if ('not' in want) return have !== want.not;
    if ('in' in want) return Array.isArray(want.in) && want.in.includes(have);
    if ('equals' in want) return have === want.equals;
    return isRecord(have) ? matches(have, want) : false;
  });
}

function serviceOver(typed: string, clients: string[]): CommunityPublicPreviewService {
  const users = [
    person(COACH.id, COACH.name, false),
    ...clients.map((name, i) => person(`client-${i + 1}`, name, true)),
  ];
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [SPACE] : [],
    user: {
      findUniqueOrThrow: async () => ({ name: COACH.name, profile: null, coach_profile: null }),
      findUnique: async () => null,
      findMany: async (args?: { where?: unknown }) => users.filter((u) => matches(u, args?.where)),
    },
    communityMembership: { findMany: async () => [] },
    communityMessage: {
      findMany: async () => [
        {
          id: '00000000-0000-4000-8000-000000000001',
          body: typed,
          created_at: new Date(Date.UTC(2026, 10, 1, 7)),
        },
      ],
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

// [case, the coach's clients by stored name, what he typed in a post, the surname part that must not be sent]
const ROWS: Array<[string, string[], string, string]> = [
  [
    'his client, typed with a middle initial',
    ['Sarah Connor'],
    'Well done @Sarah J. Connor!',
    'Connor',
  ],
  [
    'his client, typed with a second surname',
    ['Priya Nair'],
    'Well done @Priya Nair Kapoor!',
    'Kapoor',
  ],
  ['a name nobody has, with a middle initial', [], 'Well done @Imani K. Mbeki!', 'Mbeki'],
  ['a name nobody has, with a particle', [], 'Well done @Juan de la Cruz!', 'Cruz'],
  ['a name nobody has, typed in lower case', [], 'well done @imani mbeki!', 'mbeki'],
  ['a name nobody has, in a script with no capitals', [], 'शाबाश @प्रिया नायर', 'नायर'],
];

describe('LS-1285-2 B1: no part of a surname stays after "@"', () => {
  it.each(ROWS)(
    'the preview never leaves part of a surname after "@" (%s)',
    async (_case, clients, typed, surname) => {
      const view = await serviceOver(typed, clients).find(TOKEN);
      expect(view).not.toBeNull();
      if (!view) return;
      expect(view.posts).toHaveLength(1);
      expect(view.posts[0].text).not.toContain(surname);
      expect(JSON.stringify(view)).not.toContain(surname);
      expect(renderSpaceLanding(view, LINKS)).not.toContain(surname);
    },
  );
});
