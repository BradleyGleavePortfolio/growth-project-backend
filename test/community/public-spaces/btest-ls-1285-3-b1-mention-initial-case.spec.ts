/**
 * LS-1285-3 B1 (B-TEST, red at 5b0e23a7): after "@", part of a name still reaches a stranger.
 *
 * OPERATOR RULING 7465495665 item 1: after "@", never send part of a name to a stranger; when the code is unsure, it
 * swaps more, not less. Item 1b: a one-letter initial keeps its full stop inside the swap. At 5b0e23a7 the "@" rule
 * knows a capital initial only (INITIALS), and after a capitalised first word it takes capitalised words only (STEP).
 * So a name the list does not hold keeps its surname when the coach types the middle initial in lower case (what a
 * phone keyboard gives: no capital after a blank, a capital after ". "), or the surname in lower case after a
 * capitalised first name. A listed name is caught in each of these forms; these rows are names the list does not
 * hold (a stored name of one word, a nickname, someone outside the community).
 *
 * Each row goes through the real find() and the real page, with the double of btest-ls-1285-2-b1-mention-surname.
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
    'a name nobody has, the middle initial in lower case',
    ['Dana Lee'],
    'Well done @Imani k. Mbeki!',
    'Mbeki',
  ],
  [
    'a name nobody has, typed in lower case up to the initial',
    ['Dana Lee'],
    'well done @imani k. Mbeki!',
    'Mbeki',
  ],
  [
    'a name nobody has, a capital first name and a lower-case surname',
    ['Dana Lee'],
    'Well done @Zofia kowalczyk!',
    'kowalczyk',
  ],
];

describe('LS-1285-3 B1: no part of a name stays after "@" (a lower-case initial, a lower-case surname)', () => {
  it.each(ROWS)(
    'the preview never leaves part of a name after "@" (%s)',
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

  it('a listed name is caught in the same typed forms (the control: green at 5b0e23a7)', async () => {
    for (const typed of ['Well done @Imani k. Mbeki!', 'Well done @Imani mbeki!']) {
      const view = await serviceOver(typed, ['Imani Mbeki']).find(TOKEN);
      expect(view?.posts[0].text).toBe('Well done a member!');
    }
  });
});
