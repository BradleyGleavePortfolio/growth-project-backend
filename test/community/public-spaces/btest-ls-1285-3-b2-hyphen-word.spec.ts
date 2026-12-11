/**
 * LS-1285-3 B2 (B-TEST, red at 5b0e23a7): one stored name can turn everyday words on the public page into
 * "a member".
 *
 * OPERATOR RULING 7465495665 item 2a/2b made the list fold hyphens and blanks together, so that a hyphenated stored
 * name is caught in each typed form. At 5b0e23a7 a stored name with a word made only of hyphens still counts as two
 * words for the two-word guard (memberNameSwap), and the hyphen is then folded away when the list is built
 * (namesPattern). So "the -" lists the single word "the", "Hope - Jones" lists "hope" (its first two words), and
 * "- -" lists the empty form, which swaps a lone "@". At bb0da5df the list kept the hyphen as typed, so none of
 * these matched an everyday word: this is new this round.
 *
 * Who can do it: anyone. Sign-up takes any name (auth.dto.ts RegisterDto.name), joining by the public link writes a
 * membership row (community-public-invites.service.ts join()), and the list reads every membership of the
 * workspace in any status (peopleNames()), so removing that person does not undo it. It then holds for the space
 * name, the description and every post on every public link of that coach, in the JSON and on the page.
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
  name: 'The Morning Crew',
  description: 'Hope to see you at the park. The plan for the week is in the first post.',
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

// [case, the stored names on the coach's list, what he typed in a post]
const ROWS: Array<[string, string[], string]> = [
  [
    'a stored name whose second word is one hyphen',
    ['Dana Lee', 'the -'],
    'Welcome to the Morning Crew. The plan for the week is up.',
  ],
  [
    'a stored name with a lone hyphen between two words',
    ['Dana Lee', 'Hope - Jones'],
    'Hope you all enjoy the plan. I hope to see you there.',
  ],
  ['a stored name of two hyphens', ['Dana Lee', '- -'], 'Class @ the park, 7am sharp.'],
];

describe('LS-1285-3 B2: a stored name with a hyphen-only word does not put everyday words on the list', () => {
  it.each(ROWS)(
    'the space name, the description and the post reach a stranger as typed (%s)',
    async (_case, clients, typed) => {
      const view = await serviceOver(typed, clients).find(TOKEN);
      expect(view).not.toBeNull();
      if (!view) return;
      expect(view.space.name).toBe(SPACE.name);
      expect(view.space.description).toBe(SPACE.description);
      expect(view.posts).toHaveLength(1);
      expect(view.posts[0].text).toBe(typed);
      const page = renderSpaceLanding(view, LINKS);
      expect(page).toContain(SPACE.name);
      expect(page).toContain(typed);
    },
  );

  it('without that stored name the same words are sent as typed, and a real name is still swapped (the control: green at 5b0e23a7)', async () => {
    for (const [, , typed] of ROWS) {
      const view = await serviceOver(typed, ['Dana Lee']).find(TOKEN);
      expect(view?.space.name).toBe(SPACE.name);
      expect(view?.posts[0].text).toBe(typed);
    }
    const view = await serviceOver('Great work Dana Lee, and thanks @Dana!', [
      'Dana Lee',
      'the -',
    ]).find(TOKEN);
    expect(view?.posts[0].text).toBe('Great work a member, and thanks a member!');
  });
});
