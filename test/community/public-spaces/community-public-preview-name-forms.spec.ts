/**
 * FIX-1285-3 (OPERATOR RULING 7470583688 items 1 and 2): every form of a name after "@", in any case or script, and a
 * stored name with a word of no letter or digit. One table; each row goes through the real find() and the real page,
 * in the post, the description and the space name, with the double of btest-ls-1285-3-b1-mention-initial-case.
 *
 * Item 1: after "@" an initial is any one letter, either case, with or without its full stop (1a); one lower-case
 * word is taken once, on the same line and inside the four words, and an initial does not use it up (1b, whose price
 * is "@Dana great job" reading "a member job"); "St.", "Ste.", "Jr.", "Sr.", "ter", "zu", "bint", "do" and a joined
 * "d'" go with the name, and case is Unicode letter case (1c). Item 2: a stored word with no letter or digit is
 * dropped before the words are counted, so "Mary - Jane Smith" lists "Mary Jane" and never a lone "Mary".
 */
import { JwksVerifierService } from '../../../src/auth/jwks.service';
import {
  A_MEMBER,
  CommunityPublicPreviewService,
  PublicSpacePreview,
} from '../../../src/community/public-spaces/community-public-preview.service';
import { renderSpaceLanding } from '../../../src/invite-landing/space-landing.html';
import { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const TOKEN = 'Tok_en-0123456789abcde';
const COACH = { id: 'coach-1', name: 'Sam Rivera' };
type Field = 'post' | 'description' | 'name';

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

/** The typed text in one field, the other two neutral. */
function serviceOver(field: Field, typed: string, stored: string[]) {
  const space = {
    id: '00000000-0000-4000-8000-0000000000b1',
    workspace_id: '00000000-0000-4000-8000-0000000000a1',
    name: field === 'name' ? typed : 'Everyone',
    description: field === 'description' ? typed : null,
    coach_id: COACH.id,
  };
  const users = [
    person(COACH.id, COACH.name, false),
    ...stored.map((name, i) => person(`client-${i + 1}`, name, true)),
  ];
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
          body: field === 'post' ? typed : 'Hello all',
          created_at: new Date(Date.UTC(2026, 10, 1, 7)),
        },
      ],
    },
    communitySpaceRead: { findMany: async () => [] },
  });
  return new CommunityPublicPreviewService(prisma, stub<JwksVerifierService>({}));
}

const textOf = (view: PublicSpacePreview, field: Field) =>
  field === 'post'
    ? view.posts[0]?.text
    : field === 'name'
      ? view.space.name
      : view.space.description;

const LINKS = {
  token: TOKEN,
  app_store_url: 'https://example.test/ios',
  play_store_url: 'https://example.test/android',
  android_package: 'com.growthproject.app',
  platform: 'ios' as const,
  nonce: 'n',
};

const ONE = ['Dana Lee'];
const MARY = ['Dana Lee', 'Mary - Jane Smith'];

// [case, the stored names, what the coach typed, what a stranger reads, words never sent]
const ROWS: Array<[string, string[], string, string, string[]]> = [
  // Red at the B-TEST merge (49f5131c), green at the fix.
  [
    '1a: a lower-case initial, all in lower case',
    ONE,
    'Well done @imani k. mbeki!',
    `Well done ${A_MEMBER}!`,
    ['mbeki'],
  ],
  [
    '1b: a lower-case word after a capitalised surname',
    ONE,
    'Well done @Priya Nair kapoor!',
    `Well done ${A_MEMBER}!`,
    ['Nair', 'kapoor'],
  ],
  ['1c: the title "St."', ONE, 'Thanks @Mary St. John!', `Thanks ${A_MEMBER}!`, ['John']],
  [
    '1c: the particle "ter", then a lower-case word',
    ONE,
    'Thanks @Anna ter horst!',
    `Thanks ${A_MEMBER}!`,
    ['horst'],
  ],
  [
    '1c: a joined "d\'", then a lower-case word',
    ONE,
    "Thanks @Jean d'Arcy kowalczyk!",
    `Thanks ${A_MEMBER}!`,
    ['Arcy', 'kowalczyk'],
  ],
  [
    '1a: a Cyrillic lower-case initial',
    ONE,
    'Браво @Анна к. Петрова!',
    `Браво ${A_MEMBER}!`,
    ['Петрова'],
  ],
  [
    '1b: a Cyrillic lower-case surname',
    ONE,
    'Браво @Анна петрова!',
    `Браво ${A_MEMBER}!`,
    ['петрова'],
  ],
  [
    '1b: a Greek lower-case surname',
    ONE,
    'Μπράβο @Ελένη παπαδοπούλου!',
    `Μπράβο ${A_MEMBER}!`,
    ['παπαδοπούλου'],
  ],
  [
    '1b, the accepted price: one everyday word goes',
    ONE,
    '@Dana great job',
    `${A_MEMBER} job`,
    ['great'],
  ],
  [
    '1b after a listed name typed with "@"',
    ONE,
    'Thanks @Dana Lee great job',
    `Thanks ${A_MEMBER} job`,
    ['great'],
  ],
  [
    '2c: "Mary - Jane Smith" stored, "Mary Jane" typed',
    MARY,
    'Great work Mary Jane today',
    `Great work ${A_MEMBER} today`,
    ['Jane'],
  ],
  [
    '2a: "Mary - Jane Smith" stored, a plain "Mary" stays',
    MARY,
    'Mary, see you at the park',
    'Mary, see you at the park',
    [],
  ],
  // Green at the merge and at the fix.
  [
    '2c: "Mary-Jane Smith" typed',
    MARY,
    'Great work Mary-Jane Smith today',
    `Great work ${A_MEMBER} today`,
    ['Jane', 'Smith'],
  ],
  [
    '2c: "Mary Smith" typed',
    MARY,
    'Great work Mary Smith today',
    `Great work ${A_MEMBER} today`,
    ['Smith'],
  ],
  [
    '2c: "Mary Jane Smith" typed',
    MARY,
    'Great work Mary Jane Smith today',
    `Great work ${A_MEMBER} today`,
    ['Jane', 'Smith'],
  ],
  [
    '1b: a lower-case "@" word takes one word, not two',
    ONE,
    '@imani thanks for',
    `${A_MEMBER} for`,
    ['imani', 'thanks'],
  ],
  [
    'a malformed "@" stays as typed',
    ONE,
    'Class @ the park, 7am sharp.',
    'Class @ the park, 7am sharp.',
    [],
  ],
  ['an address stays', ONE, 'write to name@host stays', 'write to name@host stays', []],
  [
    'a capital joined by an apostrophe is no initial',
    ONE,
    "Thanks @Sean O'Brien!",
    `Thanks ${A_MEMBER}!`,
    ['Brien'],
  ],
  [
    'a capital joined by a hyphen is no initial',
    ONE,
    '@Mary J-Smith, well done',
    `${A_MEMBER}, well done`,
    ['Smith'],
  ],
];

const CASES = ROWS.flatMap(([name, ...rest]) =>
  (['post', 'description', 'name'] as const).map(
    (field) => [`${name} (${field})`, field, ...rest] as const,
  ),
);

describe('FIX-1285-3: every form of a name after "@", and a stored word of symbols only', () => {
  it.each(CASES)('%s', async (_case, field, stored, typed, sent, hidden) => {
    const view = await serviceOver(field, typed, stored).find(TOKEN);
    expect(view).not.toBeNull();
    if (!view) return;
    expect(textOf(view, field)).toBe(sent);
    const page = renderSpaceLanding(view, LINKS);
    for (const word of hidden) {
      expect(JSON.stringify(view)).not.toContain(word);
      expect(page).not.toContain(word);
    }
  });
});
