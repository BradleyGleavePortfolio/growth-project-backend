/**
 * FIX-1285-2 (OPERATOR RULING 7465495665): the rest of LS-1285-2 B1's class and B2's, through the real find() and
 * the real page, beside the two B-TEST specs.
 *
 * B1's class: after "@", no word of a name reaches the link, and a listed name in the ruling's forms never does
 * (items 1a-1e, 2a-2c); text with no "@" and no listed name stays as typed (round 1's rows).
 * B2's class: building and running the swap never throws out of find(); each stored name adds a bounded length to
 * the pattern (items 3a, 3b); when the swap fails anyway, that text is left out and the log names no one (3c).
 *
 * The double answers the list read by its `where`, as the B-TEST specs' does.
 */
import { Logger } from '@nestjs/common';
import { JwksVerifierService } from '../../../src/auth/jwks.service';
import {
  A_MEMBER,
  CommunityPublicPreviewService,
  namesPattern,
} from '../../../src/community/public-spaces/community-public-preview.service';
import { renderSpaceLanding } from '../../../src/invite-landing/space-landing.html';
import { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const TOKEN = 'Tok_en-0123456789abcde';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const SPACE_ID = '00000000-0000-4000-8000-0000000000b1';
const COACH = { id: 'coach-1', name: 'Sam Rivera' };
/** The per-name bound the fix sets (service NAME_MAX): a stored name of more folded characters is not matched plain. */
const NAME_MAX = 120;

type Field = 'post' | 'name' | 'description';
type Space = { name: string; description: string | null; posts: string[] };

/** A client of the coach, as the database holds them for the list's reads. */
function client(i: number, name: string) {
  return {
    id: `client-${i}`,
    name,
    coach_id: COACH.id,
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

function serviceOver(space: Space, clients: string[]): CommunityPublicPreviewService {
  const users = [
    { ...client(0, COACH.name), id: COACH.id, coach_id: null },
    ...clients.map((name, i) => client(i + 1, name)),
  ];
  const row = {
    id: SPACE_ID,
    workspace_id: WORKSPACE,
    name: space.name,
    description: space.description,
    coach_id: COACH.id,
  };
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [row] : [],
    user: {
      findUniqueOrThrow: async () => ({ name: COACH.name, profile: null, coach_profile: null }),
      findUnique: async () => null,
      findMany: async (args?: { where?: unknown }) => users.filter((u) => matches(u, args?.where)),
    },
    communityMembership: { findMany: async () => [] },
    communityMessage: {
      findMany: async () =>
        space.posts.map((body, i) => ({
          id: `00000000-0000-4000-8000-00000000000${i + 1}`,
          body,
          created_at: new Date(Date.UTC(2026, 10, 1, 7 - i)),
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

function spaceWith(field: Field, typed: string): Space {
  return {
    name: field === 'name' ? typed : 'Everyone',
    description: field === 'description' ? typed : null,
    posts: field === 'post' ? [typed] : [],
  };
}

/** Two words, `length` characters in all (a space between them), as a stored name. */
const longName = (length: number) => {
  const first = Math.floor((length - 1) / 2);
  return `L${'o'.repeat(first - 1)} N${'g'.repeat(length - first - 2)}`;
};

// [case, the coach's clients by stored name, field, what he typed, what is sent, words never sent]
const ROWS: Array<[string, string[], Field, string, string, string[]]> = [
  // B1's class, red at the test commit.
  [
    '1a: a listed name, then a hyphen and a second surname',
    ['Priya Nair'],
    'post',
    '@Priya Nair-Kapoor did it',
    `${A_MEMBER} did it`,
    ['Kapoor'],
  ],
  ['1b: a title keeps its full stop', [], 'post', '@Dr. Tom Hardy', A_MEMBER, ['Tom', 'Hardy']],
  [
    '1b: a title at the end of a line',
    [],
    'post',
    'Thanks @Dr. Tom Hardy\nSee you Monday',
    `Thanks ${A_MEMBER}\nSee you Monday`,
    ['Tom', 'Hardy'],
  ],
  [
    '1c: a particle and the word after it',
    [],
    'post',
    '@Ludwig van Beethoven rocks',
    `${A_MEMBER} rocks`,
    ['Beethoven'],
  ],
  [
    '1c: two particles, one off the list',
    [],
    'post',
    'Congrats @Maria de los Angeles Garcia!',
    `Congrats ${A_MEMBER}!`,
    ['Angeles', 'Garcia'],
  ],
  [
    '1d: a script with no capitals (Arabic)',
    [],
    'post',
    'أحسنت @محمد علي',
    `أحسنت ${A_MEMBER}`,
    ['علي'],
  ],
  [
    '1d: Devanagari with vowel signs',
    [],
    'post',
    'शाबाश @प्रिया नायर जी',
    `शाबाश ${A_MEMBER}`,
    ['नायर'],
  ],
  [
    '1e: a lower-case first word takes the next word',
    [],
    'post',
    '@imani thanks for',
    `${A_MEMBER} for`,
    ['imani'],
  ],
  [
    '2a: first and second word of a three-word name',
    ['María García López'],
    'post',
    'María García ganó',
    `${A_MEMBER} ganó`,
    ['Garc'],
  ],
  [
    '2b: spaces for a stored hyphen',
    ['Mary-Jane Smith'],
    'post',
    'Thanks Mary Jane Smith',
    `Thanks ${A_MEMBER}`,
    ['Smith'],
  ],
  [
    '2b: a hyphen for a stored space',
    ['Mary Jane Smith'],
    'post',
    'Thanks Mary-Jane Smith',
    `Thanks ${A_MEMBER}`,
    ['Smith'],
  ],
  [
    '2c: a middle initial with its full stop',
    ['Dana Lee'],
    'post',
    'Nice one Dana M. Lee',
    `Nice one ${A_MEMBER}`,
    ['Lee'],
  ],
  [
    '2c: a middle initial without one',
    ['Dana Lee'],
    'description',
    'Led by Dana M Lee',
    `Led by ${A_MEMBER}`,
    ['Lee'],
  ],
  [
    '2a: in the space name',
    ['María García López'],
    'name',
    'María García crew',
    `${A_MEMBER} crew`,
    ['Garc'],
  ],
  // Green at the test commit and at the fix: the line ends a mention; round 1's rows stay.
  [
    'a line break ends the lower-case mention',
    [],
    'post',
    '@imani\nthanks',
    `${A_MEMBER}\nthanks`,
    ['imani'],
  ],
  [
    'round 1: a longer word is not the name',
    ['Riley Quinn'],
    'post',
    'Riley Quinnton is not Riley Quinn',
    `Riley Quinnton is not ${A_MEMBER}`,
    [],
  ],
  [
    'round 1: an address stays',
    ['Riley Quinn'],
    'post',
    'write to name@host stays',
    'write to name@host stays',
    [],
  ],
  [
    'round 1: a comma and a full stop end a mention',
    ['Riley Quinn'],
    'post',
    'Ask @someone_else, then @jo.',
    `Ask ${A_MEMBER}, then ${A_MEMBER}.`,
    ['someone_else'],
  ],
];

describe('FIX-1285-2: no part of a name after "@", every listed form swapped', () => {
  it.each(ROWS)('%s', async (_case, clients, field, typed, sent, hidden) => {
    const view = await serviceOver(spaceWith(field, typed), clients).find(TOKEN);
    expect(view).not.toBeNull();
    if (!view) return;
    const got =
      field === 'post'
        ? view.posts[0]?.text
        : field === 'name'
          ? view.space.name
          : view.space.description;
    expect(got).toBe(sent);
    const page = renderSpaceLanding(view, LINKS);
    for (const word of hidden) {
      expect(JSON.stringify(view)).not.toContain(word);
      expect(page).not.toContain(word);
    }
  });
});

describe('FIX-1285-2: a long stored name never takes the link down (B2)', () => {
  it.each([[20_000], [2_000]])(
    'a stored name of %i characters beside a listed one: find() answers and both are swapped',
    async (length) => {
      const long = longName(length);
      const first = long.split(' ')[0];
      const view = await serviceOver(
        { name: 'Everyone', description: null, posts: ['Priya Nair did it', `Go @${first}`] },
        [long, 'Priya Nair'],
      ).find(TOKEN);
      expect(view).not.toBeNull();
      expect(view?.posts.map((p) => p.text)).toEqual([`${A_MEMBER} did it`, `Go ${A_MEMBER}`]);
    },
  );

  it('the bound itself: a name at the bound is swapped typed plain, one over it stays, "@" still covers it', async () => {
    const at = longName(NAME_MAX);
    const over = longName(NAME_MAX + 1).replace(/^L/, 'K');
    const view = await serviceOver(
      {
        name: 'Everyone',
        description: null,
        posts: [`Hi ${at}!`, `Hi ${over}!`, `Hi @${over}!`],
      },
      [at, over, 'Priya Nair'],
    ).find(TOKEN);
    expect(view?.posts.map((p) => p.text)).toEqual([
      `Hi ${A_MEMBER}!`,
      `Hi ${over}!`,
      `Hi ${A_MEMBER}!`,
    ]);
  });

  it('3a: the pattern builder takes a 20,000-character name: a loop, not a call per character', () => {
    const [first, last] = longName(20_000).toLowerCase().split(' ');
    const pattern = namesPattern([[first, last]]);
    expect(pattern.startsWith(first)).toBe(true);
    expect(pattern.endsWith(last)).toBe(true);
  });
});

describe('FIX-1285-2: a swap that fails leaves its text out and names no one (3c)', () => {
  const MARK = '\u{1F9EA}';
  afterEach(() => jest.restoreAllMocks());

  it.each<[Field]>([['post'], ['name'], ['description']])(
    'a failing %s is left out, find() still answers, the log has the space id and the error name only',
    async (field) => {
      const typed = `Secret ${MARK} for Priya Nair`;
      const space: Space = {
        name: field === 'name' ? typed : 'Everyone',
        description: field === 'description' ? typed : 'Led by @Priya Nair',
        posts:
          field === 'post'
            ? [typed, 'Great work @Priya Nair today']
            : ['Great work @Priya Nair today'],
      };
      const service = serviceOver(space, ['Priya Nair']);
      const lines: string[] = [];
      for (const level of ['warn', 'error'] as const)
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      const normalize = String.prototype.normalize;
      jest.spyOn(String.prototype, 'normalize').mockImplementation(function (
        this: string,
        form?: string,
      ) {
        if (this.includes(MARK)) throw new Error('cannot fold Priya Nair');
        return normalize.call(this, form);
      });
      const view = await service.find(TOKEN);
      jest.restoreAllMocks();
      expect(view).not.toBeNull();
      if (!view) return;
      expect(view.posts.map((p) => p.text)).toEqual([`Great work ${A_MEMBER} today`]);
      expect(view.space.name).toBe(field === 'name' ? '' : 'Everyone');
      expect(view.space.description).toBe(field === 'description' ? null : `Led by ${A_MEMBER}`);
      expect(JSON.stringify(view)).not.toContain('Secret');
      expect(renderSpaceLanding(view, LINKS)).not.toContain('Secret');
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toContain(SPACE_ID);
        expect(line).toContain('Error');
        expect(line).not.toContain('Priya');
        expect(line).not.toContain('Secret');
        expect(line).not.toContain('cannot fold');
      }
    },
  );

  it('a stored name the swap cannot read: every text is left out, find() still answers', async () => {
    const service = serviceOver(
      {
        name: 'Everyone',
        description: 'Led by @Priya Nair',
        posts: ['Great work Priya Nair today'],
      },
      ['Priya Nair', `Kai ${MARK} Lee`],
    );
    const lines: string[] = [];
    for (const level of ['warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    const normalize = String.prototype.normalize;
    jest.spyOn(String.prototype, 'normalize').mockImplementation(function (
      this: string,
      form?: string,
    ) {
      if (this.includes(MARK)) throw new Error('cannot fold Kai Lee');
      return normalize.call(this, form);
    });
    const view = await service.find(TOKEN);
    jest.restoreAllMocks();
    expect(view).not.toBeNull();
    if (!view) return;
    expect(view.posts).toEqual([]);
    expect(view.space.name).toBe('');
    expect(view.space.description).toBeNull();
    expect(JSON.stringify(view)).not.toContain('Priya');
    expect(renderSpaceLanding(view, LINKS)).not.toContain('Priya');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toContain(SPACE_ID);
      expect(line).not.toContain('Kai');
      expect(line).not.toContain('cannot fold');
    }
  });
});
