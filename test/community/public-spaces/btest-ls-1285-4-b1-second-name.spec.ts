/**
 * LS-1285-4 B1 (B-TEST, red at 8caec0bf): after a listed name typed with "@", the last word of a second listed name
 * is sent to a stranger.
 *
 * FIX-1285-3 (19af3a97) let the "@" rule take one lower-case word after a mention (ruling 7470583688 item 1b), and
 * MORE carries that rule on after a listed name typed with "@" (swapFolded). So "@Dana Lee and Maria Garcia" is now
 * one swap. A second listed name that starts inside that reach and ends past it ("Maria Garcia Lopez") is found by
 * the list, but swapFolded drops a match that starts before the last cut, so its last word stays as typed:
 * "Great work @Dana Lee and Maria Garcia Lopez" reads "Great work a member Lopez". At 5b0e23a7 the same post read
 * "Great work a member and a member": this is new this round. The same happens for every typed form the list knows
 * that is three words long as typed: a three-word stored name, a middle initial (ruling 7465495665 item 2c), a
 * hyphenated stored name typed with a blank (item 2b), and a title before a two-word name.
 *
 * Each row goes through the real find() and the real page, with the double of btest-ls-1285-3-b2-hyphen-word.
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
const SPACE_ID = '00000000-0000-4000-8000-0000000000b1';
const COACH = { id: 'coach-1', name: 'Alex Rivera' };

/** A person as the database holds them for the list's reads: the coach's own client, no row needed. */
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

/** The coach typed `typed` as a post, as the space's description and as its name. */
function serviceOver(typed: string, clients: string[]): CommunityPublicPreviewService {
  const users = [
    person(COACH.id, COACH.name, false),
    ...clients.map((name, i) => person(`client-${i + 1}`, name, true)),
  ];
  const space = {
    id: SPACE_ID,
    workspace_id: WORKSPACE,
    name: typed,
    description: typed,
    coach_id: COACH.id,
  };
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [space] : [],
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

// [case, the stored names on the coach's list, what he typed, the part of a listed name that must not be sent]
const ROWS: Array<[string, string[], string, string]> = [
  [
    'a three-word name after "and"',
    ['Dana Lee', 'Maria Garcia Lopez'],
    'Great work @Dana Lee and Maria Garcia Lopez this week',
    'Lopez',
  ],
  [
    'a three-word name after "with"',
    ['Dana Lee', 'Maria Garcia Lopez'],
    '@Dana Lee with Maria Garcia Lopez at the park',
    'Lopez',
  ],
  [
    'a middle initial typed in the second name',
    ['Dana Lee', 'Priya Nair'],
    'Welcome @Dana Lee and Priya S. Nair to the crew',
    'Nair',
  ],
  [
    'a hyphenated stored name typed with a blank',
    ['Dana Lee', 'Mary-Jane Smith'],
    '@Dana Lee and Mary Jane Smith hit a new best',
    'Smith',
  ],
  [
    'a title before the second name',
    ['Dana Lee', 'Tom Baker'],
    'Thanks @Dana Lee and Dr. Tom Baker for the talk',
    'Baker',
  ],
  [
    'the first name typed in lower case',
    ['Dana Lee', 'Maria Garcia Lopez'],
    'well done @dana lee and Maria Garcia Lopez',
    'Lopez',
  ],
];

describe('LS-1285-4 B1: a second listed name after a listed name typed with "@" is swapped whole', () => {
  it.each(ROWS)(
    'no part of the second listed name reaches a stranger (%s)',
    async (_case, clients, typed, part) => {
      const view = await serviceOver(typed, clients).find(TOKEN);
      expect(view).not.toBeNull();
      if (!view) return;
      expect(view.posts).toHaveLength(1);
      expect(view.posts[0].text).toContain(A_MEMBER);
      expect(view.posts[0].text).not.toContain(part);
      expect(view.space.description).not.toContain(part);
      expect(view.space.name).not.toContain(part);
      expect(renderSpaceLanding(view, LINKS)).not.toContain(part);
    },
  );

  it('with a comma between the two, with "@" on both, or with no "@", both names are swapped whole (the control: green at 8caec0bf)', async () => {
    const clients = ['Dana Lee', 'Maria Garcia Lopez'];
    const comma = await serviceOver('Great work @Dana Lee, Maria Garcia Lopez', clients).find(
      TOKEN,
    );
    expect(comma?.posts[0].text).toBe(`Great work ${A_MEMBER}, ${A_MEMBER}`);
    const both = await serviceOver('Great work @Dana Lee and @Maria Garcia Lopez', clients).find(
      TOKEN,
    );
    expect(both?.posts[0].text).not.toContain('Lopez');
    const none = await serviceOver('Great work Dana Lee and Maria Garcia Lopez', clients).find(
      TOKEN,
    );
    expect(none?.posts[0].text).toBe(`Great work ${A_MEMBER} and ${A_MEMBER}`);
  });
});
