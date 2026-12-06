/**
 * FIX-1285-1 (OPERATOR RULING 7453251120, F1: LS-1285 B1, C2, C3, C5; LO-1285's rowless, mention and cost notes): a
 * stranger with a coach's public space link never reads the full name, or any part of the surname, of anyone the
 * coach's community knows, in a coach post, the space name or its description, however the coach typed it.
 *
 * One table through the real find(): each row builds a community around one space (coach Sam Rivera) with the people
 * it names, by kind: a row in this space; a row in another of his spaces (active or removed); his client; a lapsed
 * buyer of his package; a former client who wrote in this space; someone who reacted in his community; someone in no
 * part of it (the control: a name nobody there has stays, the honest limit). The double reads a Prisma `where` the way
 * the database does for the filters used here (equality, not, in, OR, AND, NOT, some), and fails closed on a relation
 * it does not hold, so a list read through a filter it does not know finds nobody and the row goes red.
 * The live proof is test/rls/community-public-preview-names-rls.spec.ts.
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
const OTHER_SPACE = '00000000-0000-4000-8000-0000000000b2';
const COACH = { id: 'coach-1', name: 'Sam Rivera' };
const OTHER_COACH = 'coach-2';

type Kind =
  | 'row here'
  | 'row elsewhere'
  | 'removed elsewhere'
  | 'client'
  | 'lapsed buyer'
  | 'wrote here'
  | 'reacted'
  | 'outsider';
type Field = 'post' | 'name' | 'description';

/** A person as the database holds them for these reads: the user row and the rows that tie them to the community. */
function person(i: number, name: string, kind: Kind) {
  return {
    id: `user-${i}`,
    name,
    coach_id: kind === 'client' ? COACH.id : kind === 'outsider' ? OTHER_COACH : null,
    community_memberships:
      kind === 'row here'
        ? [{ workspace_id: WORKSPACE, cohort_id: SPACE_ID, status: 'active' }]
        : kind === 'row elsewhere'
          ? [{ workspace_id: WORKSPACE, cohort_id: OTHER_SPACE, status: 'active' }]
          : kind === 'removed elsewhere'
            ? [{ workspace_id: WORKSPACE, cohort_id: OTHER_SPACE, status: 'removed' }]
            : [],
    purchases_as_client:
      kind === 'lapsed buyer' ? [{ coach_user_id: COACH.id, status: 'expired' }] : [],
    community_messages_sent:
      kind === 'wrote here' ? [{ workspace_id: WORKSPACE, cohort_id: SPACE_ID }] : [],
    community_responses: kind === 'reacted' ? [{ workspace_id: WORKSPACE }] : [],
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
      if ('some' in want) return list.some((x) => matches(x, want.some));
      if ('none' in want) return !list.some((x) => matches(x, want.none));
      if ('every' in want) return list.every((x) => matches(x, want.every));
      throw new Error(`the double cannot read ${key}: ${JSON.stringify(want)}`);
    }
    if ('not' in want) return have !== want.not;
    if ('in' in want) return Array.isArray(want.in) && want.in.includes(have);
    if ('equals' in want) return have === want.equals;
    // A relation this double does not hold finds nothing (fails closed).
    return isRecord(have) ? matches(have, want) : false;
  });
}

function serviceOver(
  field: Field,
  typed: string,
  people: ReturnType<typeof person>[],
): CommunityPublicPreviewService {
  const space = {
    id: SPACE_ID,
    workspace_id: WORKSPACE,
    name: field === 'name' ? typed : 'Everyone',
    description: field === 'description' ? typed : null,
    coach_id: COACH.id,
  };
  const users = [{ ...person(0, COACH.name, 'outsider'), id: COACH.id, coach_id: null }, ...people];
  const rows = users.flatMap((u) =>
    u.community_memberships.map((m) => ({ ...m, user_id: u.id, user: { name: u.name } })),
  );
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [space] : [],
    user: {
      findUniqueOrThrow: async () => ({ name: COACH.name, profile: null, coach_profile: null }),
      findUnique: async () => null,
      findMany: async (args?: { where?: unknown }) => users.filter((u) => matches(u, args?.where)),
    },
    communityMembership: {
      findMany: async (args?: { where?: unknown }) => rows.filter((r) => matches(r, args?.where)),
    },
    communityMessage: {
      findMany: async () =>
        field === 'post'
          ? [
              {
                id: '00000000-0000-4000-8000-000000000001',
                body: typed,
                created_at: new Date(Date.UTC(2026, 10, 1, 7)),
              },
            ]
          : [],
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

// [case, the people the community holds (name, kind), where the coach typed it, what he typed, what is sent,
//  a word that must not appear anywhere in the JSON or the page ('' for the control)]
const TABLE: Array<[string, Array<[string, Kind]>, Field, string, string, string]> = [
  // LS-1285 C2's six probe rows: a person with a row here, typed another way.
  [
    'C2: a curly apostrophe for a straight one',
    [["Dana O'Neil", 'row here']],
    'post',
    'Nice one Dana O’Neil',
    `Nice one ${A_MEMBER}`,
    'Neil',
  ],
  [
    'C2: no accents typed',
    [['José García', 'row here']],
    'post',
    'Great job Jose Garcia',
    `Great job ${A_MEMBER}`,
    'Garc',
  ],
  [
    'C2: decomposed letters',
    [['José García', 'row here']],
    'post',
    'Great job José García'.normalize('NFD'),
    `Great job ${A_MEMBER}`,
    'Garc',
  ],
  [
    'C2: a middle name left out',
    [['Dana Marie Lee', 'row here']],
    'post',
    'Nice one Dana Lee',
    `Nice one ${A_MEMBER}`,
    'Lee',
  ],
  [
    'C2: "@" and a middle name left out',
    [['Dana Marie Lee', 'row here']],
    'post',
    'Nice one @Dana Lee',
    `Nice one ${A_MEMBER}`,
    'Lee',
  ],
  [
    'C2: a suffix left out',
    [['Dana Lee Jr.', 'row here']],
    'post',
    'Nice one Dana Lee',
    `Nice one ${A_MEMBER}`,
    'Lee',
  ],
  // LS-1285 B1: each kind of person the community knows, with no row in this space.
  [
    'a member of another of his spaces',
    [['Ana Okafor', 'row elsewhere']],
    'post',
    'Huge week for Ana Okafor',
    `Huge week for ${A_MEMBER}`,
    'Okafor',
  ],
  [
    'a member of another of his spaces, by "@"',
    [['Ana Okafor', 'row elsewhere']],
    'post',
    'Huge week for @Ana Okafor!',
    `Huge week for ${A_MEMBER}!`,
    'Okafor',
  ],
  [
    'a member removed from another of his spaces',
    [['Ben Castillo', 'removed elsewhere']],
    'post',
    'Thanks Ben Castillo',
    `Thanks ${A_MEMBER}`,
    'Castillo',
  ],
  [
    'his client, in capitals',
    [['Priya Nair', 'client']],
    'post',
    'Go PRIYA NAIR',
    `Go ${A_MEMBER}`,
    'NAIR',
  ],
  [
    'a lapsed buyer of his package',
    [['Mo Haddad', 'lapsed buyer']],
    'post',
    'Welcome back Mo Haddad',
    `Welcome back ${A_MEMBER}`,
    'Haddad',
  ],
  [
    'a former client who wrote in this space',
    [['Lena Fischer', 'wrote here']],
    'post',
    'Miss you Lena Fischer',
    `Miss you ${A_MEMBER}`,
    'Fischer',
  ],
  [
    'someone who reacted in his community',
    [['Theo Brandt', 'reacted']],
    'post',
    'Nice Theo Brandt',
    `Nice ${A_MEMBER}`,
    'Brandt',
  ],
  // LS-1285 C3 and "@" with a name the list lacks: the whole name goes, never "a member Mbeki".
  [
    '"@First Last" nobody has',
    [],
    'post',
    'Well done @Imani Mbeki!',
    `Well done ${A_MEMBER}!`,
    'Mbeki',
  ],
  [
    '"@" right after punctuation',
    [],
    'post',
    'Great session today.@Dana',
    `Great session today.${A_MEMBER}`,
    'Dana',
  ],
  ['a full-width "＠"', [], 'post', 'Thanks ＠Dana', `Thanks ${A_MEMBER}`, 'Dana'],
  ['"@" and a Devanagari first name', [], 'post', 'शाबाश @प्रिया', `शाबाश ${A_MEMBER}`, 'प्रिया'],
  // The coach's own words the link shows besides his posts.
  [
    'the space name',
    [['Ana Okafor', 'row elsewhere']],
    'name',
    'Ana Okafor’s group',
    `${A_MEMBER}’s group`,
    'Okafor',
  ],
  [
    'the space description',
    [['Priya Nair', 'client']],
    'description',
    'Led with Priya Nair every Monday.',
    `Led with ${A_MEMBER} every Monday.`,
    'Nair',
  ],
  // The control: a name nobody in his community has stays (the honest limit).
  [
    'control: a name nobody in the community has',
    [['Jordan Blake', 'outsider']],
    'post',
    'Big shout to Jordan Blake',
    'Big shout to Jordan Blake',
    '',
  ],
];

describe('FIX-1285-1: the link never names anyone the coach’s community knows', () => {
  it.each(TABLE)('%s', async (_case, named, field, typed, sent, hidden) => {
    const people = named.map(([name, kind], i) => person(i + 1, name, kind));
    const view = await serviceOver(field, typed, people).find(TOKEN);
    expect(view).not.toBeNull();
    if (!view) return;
    const got =
      field === 'post'
        ? view.posts[0].text
        : field === 'name'
          ? view.space.name
          : view.space.description;
    expect(got).toBe(sent);
    if (!hidden) return;
    expect(JSON.stringify(view)).not.toContain(hidden);
    expect(renderSpaceLanding(view, LINKS)).not.toContain(hidden);
  });
});
