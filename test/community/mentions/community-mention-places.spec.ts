/**
 * COMMUNITY-MENTIONS-BE-2-R (agent 203; R1, #ALM-E88): the class-first table for where a space message names each
 * person. Every write path that takes a message's mentions (a text message, a thread reply, a photo caption, a send
 * under an Idempotency-Key, an edit) runs the same rows: a place is kept only when it lies inside the body as stored,
 * starts with "@", overlaps no place kept before it and reads "@" plus the person's first name, and only for a
 * person mentionable() passes; a failing place is dropped without a word (never a 400) and a person with no place
 * left is not stored. A place with more words than that ("@Fay Full", a coach's list) is stored as "@Fay", and a
 * reader is given the words with the name they may see on the place: "@Fay Full", F being the coach. Places count
 * UTF-16 code units of the trimmed body. Then the edit rule, the replay and the switch.
 * The real service and repository run over an in-memory world (no database): `nameable` stands for mentionable()'s
 * SQL rule and `full` for the space's full-name rule (proved live in test/rls/community-mentions-rls.spec.ts). The
 * places go in by Reflect.apply and are typed unknown, so this file compiles before and after the send takes them.
 */
import { randomUUID } from 'crypto';
import { ValidationPipe } from '@nestjs/common';
import type { CommunityMessage, User } from '@prisma/client';
import { CreateMessageDto } from '../../../src/community/dto/community-message.dto';
import { mintImageKey } from '../../../src/community/images/community-image-store';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import { stub } from '../../utils/trial-fakes';

type Deps = ConstructorParameters<typeof CommunityMessagesService>;
type RepoDeps = ConstructorParameters<typeof CommunityMessagesRepository>;
type Who = 'S' | 'R' | 'V' | 'N' | 'F';
interface Place {
  start: number;
  length: number;
}
interface Row {
  message_id: string;
  user_id: string;
  places: Place[];
}

const WS = '22222222-2222-4222-8222-222222222222';
const SPACE = '11111111-1111-4111-8111-111111111111';
const ID: Record<Who, string> = {
  S: 'aaaaaaaa-0000-4000-8000-000000000001',
  R: 'aaaaaaaa-0000-4000-8000-000000000002',
  V: 'aaaaaaaa-0000-4000-8000-000000000003',
  N: 'aaaaaaaa-0000-4000-8000-000000000004',
  F: 'aaaaaaaa-0000-4000-8000-000000000005',
};
const NAME: Record<Who, string> = {
  S: 'Sam Stone',
  R: 'Rae Lund',
  V: 'Vera Moss',
  N: 'Nell Hart',
  F: 'Fay Full',
};
const keyOf = (id: string) => (Object.keys(ID) as Who[]).find((k) => ID[k] === id) ?? id;
// mentionable(): R, V and F can be named in this space; N cannot (not in it, left it, banned, moved or blocked).
const nameable = new Set([ID.R, ID.V, ID.F]);
// A space for all of the coach's clients, and F is the coach: a client reads F by the full name, everyone else by the
// first name (fullNamesFor).
const full = new Set([ID.F]);
const sam = stub<User>({ id: ID.S, role: 'student', coach_id: null });

function world() {
  const messages: CommunityMessage[] = [];
  const rows: Row[] = [];
  const communityMessage = {
    create: jest.fn(async ({ data }: { data: Partial<CommunityMessage> }) => {
      const at = new Date();
      const m = stub<CommunityMessage>({
        created_at: at,
        updated_at: at,
        deleted_at: null,
        plan_context_type: null,
        plan_context_payload: null,
        parent_message_id: null,
        high_alert: false,
        ...data,
        id: data.id ?? randomUUID(),
      });
      messages.push(m);
      return m;
    }),
    findFirst: async ({ where }: { where: { id: string } }) =>
      messages.find((m) => m.id === where.id) ?? null,
    update: async ({ where, data }: { where: { id_created_at: { id: string } }; data: object }) => {
      const m = messages.find((x) => x.id === where.id_created_at.id);
      if (!m) throw new Error('no such message');
      Object.assign(m, data, { updated_at: new Date(Date.now() + 2000) });
      return m;
    },
    updateMany: async () => ({ count: 0 }),
  };
  const mine =
    (where: { message_id: string; user_id?: string | { notIn: string[] } }) => (r: Row) =>
      r.message_id === where.message_id &&
      (where.user_id === undefined ||
        (typeof where.user_id === 'string'
          ? r.user_id === where.user_id
          : !where.user_id.notIn.includes(r.user_id)));
  const drop = (keep: (r: Row) => boolean) => rows.splice(0, rows.length, ...rows.filter(keep));
  const communityMessageMention = {
    createMany: async ({ data }: { data: Row[] }) => {
      rows.push(...data.map((r) => ({ ...r })));
      return { count: data.length };
    },
    deleteMany: async ({
      where,
    }: {
      where: { message_id: string; user_id?: { notIn: string[] } };
    }) => {
      const before = rows.length;
      drop((r) => !mine(where)(r));
      return { count: before - rows.length };
    },
    upsert: async (a: {
      where: { message_id_user_id: { message_id: string; user_id: string } };
      create: Row;
      update: { places: Place[] };
    }) => {
      const hit = rows.find(mine(a.where.message_id_user_id));
      if (hit) Object.assign(hit, a.update);
      else rows.push({ ...a.create });
      return hit ?? a.create;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { message_id: string };
      data: { places: Place[] };
    }) => {
      const hit = rows.filter(mine(where));
      for (const r of hit) r.places = data.places;
      return { count: hit.length };
    },
  };
  // The three statements the mentions code sends as SQL: mentionable() (who of the ids may be named here, with
  // their stored names), mentionsFor() (a page's rows, with names and places) and the edit's "every place []".
  const $queryRaw = async (sql: TemplateStringsArray, ...values: unknown[]) => {
    const text = sql.join('?');
    // fullNamesFor's own question (spacesOpenTo): everybody asked about is in the space.
    if (text.includes('community_can_access(t."c"')) {
      const [spaces, people] = values as [string[], string[]];
      return spaces.map((c, i) => ({ k: `${c}:${people[i]}` }));
    }
    if (/^\s*UPDATE "community_message_mentions"/.test(text)) {
      for (const r of rows) if (values.includes(r.message_id)) r.places = [];
      return [];
    }
    if (text.includes('"community_message_mentions"')) {
      const ids = values.find(Array.isArray) ?? [];
      return rows
        .filter((r) => ids.includes(r.message_id))
        .map((r) => ({ ...r, cohort_id: SPACE, name: NAME[keyOf(r.user_id) as Who] ?? null }));
    }
    if (text.includes('"User" u')) {
      const asked = values.find(Array.isArray) ?? [];
      return (Object.keys(ID) as Who[])
        .filter((k) => asked.includes(ID[k]) && nameable.has(ID[k]))
        .map((k) => ({ id: ID[k], name: NAME[k] }));
    }
    throw new Error(`unexpected query: ${text}`);
  };
  // Who said yes to the full name (NAMES-OPT-IN).
  const agreed = new Set<string>();
  const prisma: Record<string, unknown> = {
    communityMessage,
    communityMessageMention,
    communityMessageImage: {
      create: async ({ data }: { data: object }) => data,
      findMany: async () => [],
    },
    communityCohort: { findMany: async () => [{ id: SPACE, workspace: { coach_id: ID.F } }] },
    user: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.filter((u) => agreed.has(u)).map((id) => ({ id })),
    },
    $executeRaw: async () => 1,
    $queryRaw,
  };
  prisma.$transaction = async (fn: (tx: unknown) => unknown) => fn(prisma);
  const access = {
    findCohort: async (id: string) => ({
      id,
      workspace_id: WS,
      kind: 'chat',
      posting_policy: 'all',
      visibility: 'members',
      replies_enabled: true,
    }),
    canAccessCohort: async () => true,
    assertCanPost: async () => undefined,
    isWorkspaceCoach: async () => false,
    fullNamesFor: async () => (_space: string | null, person: string) => full.has(person),
  };
  const service = new CommunityMessagesService(
    stub<Deps[0]>(access),
    new CommunityMessagesRepository(stub<RepoDeps[0]>(prisma)),
    stub<Deps[2]>({ broadcastCommunityEvent: async () => undefined }),
    stub<Deps[3]>({}),
    safetyWithBlocks(),
    stub<Deps[5]>({ pushEnabled: () => false }),
    stub<Deps[6]>({
      check: async () => ({ result: 'ok', size: 2048 }),
      publish: async () => undefined,
      createSignedDownload: async () => null,
    }),
  );
  return { messages, rows, agreed, service };
}

type World = ReturnType<typeof world>;
interface Answer {
  message: { id: string; body?: string | null; mentions?: unknown };
}
// R1's ninth argument of send() and fourth of edit(), as the routes hand them on.
const sendAs = (
  w: World,
  body: string,
  places: unknown,
  o: { parent?: string; photo?: boolean; key?: string } = {},
): Promise<Answer> =>
  Reflect.apply(w.service.send, w.service, [
    sam,
    SPACE,
    body,
    undefined,
    o.parent,
    o.photo ? { key: mintImageKey(ID.S, SPACE), width: 640, height: 480 } : undefined,
    undefined,
    o.key ?? null,
    places,
  ]);
const editAs = (w: World, id: string, body: string, ...places: unknown[]): Promise<Answer> =>
  Reflect.apply(w.service.edit, w.service, [sam, id, body, ...places]);
// What is stored for a message, by person: their places.
const stored = (w: World, id: string) =>
  Object.fromEntries(
    w.rows.filter((r) => r.message_id === id).map((r) => [keyOf(r.user_id), r.places]),
  );
// What an answer says, by person: their places.
const answered = (a: Answer) =>
  Object.fromEntries(
    ((a.message.mentions ?? []) as Array<{ id: string; places?: Place[] }>).map((m) => [
      keyOf(m.id),
      m.places,
    ]),
  );
const at = (who: Who, start: number, length: number) => ({ user_id: ID[who], start, length });

/** One row: a body, the places asked, and what must be stored (and answered) by person. */
interface Case {
  row: string;
  body: string;
  asked: unknown[];
  kept: Partial<Record<Who, Place[]>>;
  /** The words as stored, where they are not the words as sent. */
  words?: string;
  /** The words and places this reader is given, where a person they see in full is named. */
  read?: { words: string; places: Case['kept'] };
}
const B = 'hi @Rae, @Vera and @Fay Full';
const r = B.indexOf('@Rae');
const v = B.indexOf('@Vera');
const f = B.indexOf('@Fay Full');
const CASES: Case[] = [
  {
    row: 'a place on "@" and the first name is kept',
    body: B,
    asked: [at('R', r, 4)],
    kept: { R: [{ start: r, length: 4 }] },
  },
  {
    row: 'inside: one unit past the end of the body is dropped',
    body: '@Rae',
    asked: [at('R', 0, 5)],
    kept: {},
  },
  { row: 'inside: a start before the body is dropped', body: B, asked: [at('R', -1, 4)], kept: {} },
  { row: 'inside: an empty place is dropped', body: B, asked: [at('R', r, 0)], kept: {} },
  {
    row: 'inside: a start or length that is no whole number is dropped (no throw)',
    body: B,
    asked: [at('R', r + 0.5, 4), { user_id: ID.R, start: `${r}`, length: 4 }],
    kept: {},
  },
  {
    row: '"@": a place on " Rae" (no "@") is dropped',
    body: 'hi Rae',
    asked: [at('R', 2, 4)],
    kept: {},
  },
  {
    row: '"@": a place on "Rae" after its "@" is dropped',
    body: B,
    asked: [at('R', r + 1, 3)],
    kept: {},
  },
  {
    row: 'name: the words are another person\'s ("@Vera" for R) and are dropped',
    body: B,
    asked: [at('R', v, 5)],
    kept: {},
  },
  {
    row: 'name: a full name is stored as the first name, whoever sent it and whatever they may read',
    body: 'hi @Rae Lund',
    asked: [at('R', 3, 9)],
    words: 'hi @Rae',
    kept: { R: [{ start: 3, length: 4 }] },
  },
  {
    row: 'name: a first name is kept, also of a person this reader sees in full; the words stay as sent',
    body: B,
    asked: [at('F', f, 4)],
    kept: { F: [{ start: f, length: 4 }] },
    read: { words: `${B} Full`, places: { F: [{ start: f, length: 9 }] } },
  },
  {
    row: 'name: every full name becomes a first name and the places behind it move up, whatever the order asked',
    body: '💪 @Fay Full, @Rae Lund and @Vera, then @Fay Full Full',
    asked: [at('V', 28, 5), at('F', 40, 9), at('R', 14, 9), at('F', 3, 9)],
    words: '💪 @Fay, @Rae and @Vera, then @Fay Full',
    kept: {
      V: [{ start: 18, length: 5 }],
      F: [
        { start: 3, length: 4 },
        { start: 30, length: 4 },
      ],
      R: [{ start: 9, length: 4 }],
    },
    read: {
      words: '💪 @Fay Full, @Rae and @Vera, then @Fay Full Full',
      places: {
        V: [{ start: 23, length: 5 }],
        F: [
          { start: 3, length: 9 },
          { start: 35, length: 9 },
        ],
        R: [{ start: 14, length: 4 }],
      },
    },
  },
  {
    row: 'name: a full name of a person who cannot be named here is shortened all the same, and nobody is stored',
    body: '@Nell Hart hi',
    asked: [at('N', 0, 10)],
    words: '@Nell hi',
    kept: {},
  },
  {
    row: "name: a name typed with no place is the sender's own words",
    body: 'Rae Lund and @Rae Lund',
    asked: [at('R', 13, 4)],
    kept: { R: [{ start: 13, length: 4 }] },
  },
  {
    row: 'name: a longer word that starts with the name ("@Raelyn") is dropped',
    body: 'hi @Raelyn',
    asked: [at('R', 3, 7)],
    kept: {},
  },
  {
    row: 'overlap: the same place twice keeps the first',
    body: B,
    asked: [at('V', v, 5), at('V', v, 5)],
    kept: { V: [{ start: v, length: 5 }] },
  },
  {
    row: 'overlap: at one start the first listed stays, the next is dropped',
    body: B,
    asked: [at('V', v, 5), at('R', v, 4)],
    kept: { V: [{ start: v, length: 5 }] },
  },
  {
    row: 'overlap: a dropped place blocks nothing after it',
    body: B,
    asked: [at('R', v, 5), at('V', v, 5)],
    kept: { V: [{ start: v, length: 5 }] },
  },
  {
    row: 'mentionable(): a person who cannot be named here is dropped, words and all',
    body: 'hi @Nell',
    asked: [at('N', 3, 5)],
    kept: {},
  },
  {
    row: 'a person is stored once with every place kept, in body order',
    body: '@Rae and @Rae',
    asked: [at('R', 9, 4), at('R', 0, 4)],
    kept: {
      R: [
        { start: 0, length: 4 },
        { start: 9, length: 4 },
      ],
    },
  },
  {
    row: 'a person with no place kept is not stored; the others are',
    body: B,
    asked: [at('R', v, 5), at('V', v, 5), at('F', f, 4)],
    kept: { V: [{ start: v, length: 5 }], F: [{ start: f, length: 4 }] },
    read: {
      words: `${B} Full`,
      places: { V: [{ start: v, length: 5 }], F: [{ start: f, length: 9 }] },
    },
  },
  {
    row: 'UTF-16: an emoji first counts two units',
    body: '💪 @Rae',
    asked: [at('R', 3, 4)],
    kept: { R: [{ start: 3, length: 4 }] },
  },
  {
    row: 'UTF-16: the same place counted in code points is dropped',
    body: '💪 @Rae',
    asked: [at('R', 2, 4)],
    kept: {},
  },
];

describe('COMMUNITY-MENTIONS-BE-2-R: the class-first table, where a space message names each person (R1)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
    process.env.FEATURE_COMMUNITY_IMAGES = 'true';
    process.env.VOICE_KEY_SIGNING_SECRET = 'mentions-places-test-secret';
  });
  afterAll(() => {
    process.env = { ...env };
  });

  const paths: Array<[string, (w: World, c: Case) => Promise<Answer>]> = [
    ['a text message', (w, c) => sendAs(w, c.body, c.asked)],
    [
      'a thread reply',
      async (w, c) => {
        const root = await sendAs(w, 'the first message', undefined);
        return sendAs(w, c.body, c.asked, { parent: root.message.id });
      },
    ],
    ['a photo caption', (w, c) => sendAs(w, c.body, c.asked, { photo: true })],
    [
      'a send under an Idempotency-Key',
      (w, c) => sendAs(w, c.body, c.asked, { key: randomUUID() }),
    ],
    [
      'an edit with the field (the new body)',
      async (w, c) => {
        const first = await sendAs(w, 'before the edit', undefined);
        return editAs(w, first.message.id, c.body, c.asked);
      },
    ],
  ];

  describe.each(paths)('%s', (_path, write) => {
    it.each(CASES.map((c) => [c.row, c] as const))('%s', async (_row, c) => {
      const w = world();
      const a = await write(w, c);
      // Never a 400 and never another word: the message is stored as sent, a full name as the first name.
      const words = c.words ?? c.body;
      expect(w.messages.find((m) => m.id === a.message.id)?.body).toBe(words);
      expect(stored(w, a.message.id)).toEqual(c.kept);
      expect(a.message.body).toBe(c.read?.words ?? words);
      expect(answered(a)).toEqual(c.read?.places ?? c.kept);
    });
  });

  it('the route trims the body before the places are read: a place counted on the untrimmed body is dropped', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const typed: { body: string; mentions?: unknown } = await pipe.transform(
      { body: '  💪 @Rae  ', mentions: [at('R', 3, 4), at('R', 5, 4)] },
      { type: 'body', metatype: CreateMessageDto },
    );
    expect(typed.body).toBe('💪 @Rae');
    const w = world();
    const a = await sendAs(w, typed.body, typed.mentions);
    expect(stored(w, a.message.id)).toEqual({ R: [{ start: 3, length: 4 }] });
  });

  it('edit: a person kept moves with the words, one left out loses the row, one added is stored', async () => {
    const w = world();
    const first = await sendAs(w, '@Rae @Vera', [at('R', 0, 4), at('V', 5, 5)]);
    expect(stored(w, first.message.id)).toEqual({
      R: [{ start: 0, length: 4 }],
      V: [{ start: 5, length: 5 }],
    });
    const edited = await editAs(w, first.message.id, 'now @Fay Full and @Rae', [
      at('F', 4, 9),
      at('R', 18, 4),
    ]);
    expect(w.messages[0].body).toBe('now @Fay and @Rae');
    expect(stored(w, first.message.id)).toEqual({
      F: [{ start: 4, length: 4 }],
      R: [{ start: 13, length: 4 }],
    });
    expect(edited.message.body).toBe('now @Fay Full and @Rae');
    expect(answered(edited)).toEqual({
      F: [{ start: 4, length: 9 }],
      R: [{ start: 18, length: 4 }],
    });
    // The field empty: nobody is named now.
    await editAs(w, first.message.id, 'now nobody', []);
    expect(stored(w, first.message.id)).toEqual({});
  });

  it('edit: no mentions field (an older build) keeps every row and sets every place []', async () => {
    const w = world();
    const first = await sendAs(w, '@Rae @Vera', [at('R', 0, 4), at('V', 5, 5)]);
    const edited = await editAs(w, first.message.id, 'Rae and Vera');
    expect(stored(w, first.message.id)).toEqual({ R: [], V: [] });
    expect(answered(edited)).toEqual({ R: [], V: [] });
  });

  it('edit with the switch off: the field is ignored, the rows stay, every place is [] and the answer carries mentions: []', async () => {
    const w = world();
    const first = await sendAs(w, '@Rae hi', [at('R', 0, 4)]);
    delete process.env.FEATURE_COMMUNITY_MENTIONS;
    const edited = await editAs(w, first.message.id, '@Vera hi', [at('V', 0, 5)]);
    expect(edited.message.mentions).toEqual([]);
    expect(stored(w, first.message.id)).toEqual({ R: [] });
  });

  it('replay: a resend under the same key answers the stored places and never reads its own list', async () => {
    const w = world();
    const key = randomUUID();
    const first = await sendAs(w, '@Rae @Vera', [at('R', 0, 4)], { key });
    const again = await sendAs(w, '@Rae @Vera', [at('V', 5, 5)], { key });
    expect(again.message.id).toBe(first.message.id);
    expect(answered(again)).toEqual({ R: [{ start: 0, length: 4 }] });
    expect(stored(w, first.message.id)).toEqual({ R: [{ start: 0, length: 4 }] });
  });

  it('replay: a full name picked from the list is the same message on a resend', async () => {
    const w = world();
    const key = randomUUID();
    const first = await sendAs(w, '@Fay Full hi', [at('F', 0, 9)], { key });
    const again = await sendAs(w, '@Fay Full hi', [at('F', 0, 9)], { key });
    expect(again.message).toEqual(first.message);
    expect(again.message.body).toBe('@Fay Full hi');
    expect(w.messages.map((m) => m.body)).toEqual(['@Fay hi']);
  });

  it('name: a message written before a yes, and before a no, follows the answer of now; its stored words stay', async () => {
    const w = world();
    const key = randomUUID();
    const read = async () => {
      const { message } = await sendAs(w, '@Rae hi', [at('R', 0, 4)], { key });
      return [message.body, message.mentions];
    };
    const first = ['@Rae hi', [{ id: ID.R, name: 'Rae', places: [{ start: 0, length: 4 }] }]];
    expect(await read()).toEqual(first);
    w.agreed.add(ID.R);
    expect(await read()).toEqual([
      '@Rae Lund hi',
      [{ id: ID.R, name: 'Rae Lund', places: [{ start: 0, length: 9 }] }],
    ]);
    w.agreed.delete(ID.R);
    expect(await read()).toEqual(first);
    expect(w.messages.map((m) => m.body)).toEqual(['@Rae hi']);
  });

  it('the switch off: the field is ignored, nothing is stored, the answer carries mentions: []', async () => {
    delete process.env.FEATURE_COMMUNITY_MENTIONS;
    const w = world();
    const a = await sendAs(w, '@Rae hi', [at('R', 0, 4)]);
    expect(a.message.mentions).toEqual([]);
    expect(w.rows).toEqual([]);
  });

  it('the answer names each person with { id, name, places }', async () => {
    const w = world();
    const a = await sendAs(w, '@Rae hi', [at('R', 0, 4)]);
    expect(a.message.mentions).toEqual([
      { id: ID.R, name: 'Rae', places: [{ start: 0, length: 4 }] },
    ]);
  });
});
