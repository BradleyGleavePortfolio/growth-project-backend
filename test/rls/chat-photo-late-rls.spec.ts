/**
 * CHAT-PHOTO-BE-3: a photo message that comes twice on a weak signal, and what happens in the chat while its photos
 * are copied. From both reviews of #1419 (LO C1 and N1, LS C1, N1 and N2), over the real routes. A send that waits for
 * the deletion of an account is in chat-photo-erase-rls.spec.ts. The world is test/utils/chat-photo-world.ts. Runs in
 * rls-live-tests.
 */
import {
  bad,
  both,
  chatPhotoWorld,
  copies,
  files,
  type Json,
  LINK_DIES,
  NO_STORAGE,
  pause,
  type Person,
  ping,
  push,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { CommunityImageStore } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { type ChatPhotoInput, ChatPhotosService } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Answer = { status: number; body: Json };
type Transaction = (run: (tx: unknown) => Promise<unknown>, options: object) => Promise<unknown>;

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE-3: a photo sent twice, or late', () => {
  const { db, H, N, newChat, call, photo, held } = chatPhotoWorld(DB_URL);
  const send = (who: Person, photos: ChatPhotoInput[], client_message_id: string = randomUUID()) =>
    call(who, 'POST', who.chat, { photos, client_message_id });
  const says = ({ status, body }: Answer) => `${status} ${body.code ?? body.error ?? 'sent'}`;
  /** Messages, pushes and pings of new messages in this chat, once the last push had time to leave. */
  const told = async (client_id: string) => {
    await pause(150);
    return [
      await db.coachMessage.count({ where: { client_id } }),
      push.mock.calls.filter(([, p]) => p.threadId === client_id).length,
      ping.mock.calls.filter(([c, e]) => c.clientId === client_id && e === 'new-message').length,
    ];
  };
  const times = (list: string[]) => {
    const seen: Record<string, number> = {};
    for (const one of list) seen[one] = (seen[one] ?? 0) + 1;
    return seen;
  };
  /** The 10-minute job, until nothing is due. */
  const job = async () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    const erasures = new VoiceErasureService(cast(db), voice, cast(images));
    while ((await erasures.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
  };

  it.each([
    ['at the same moment', 2, 0, 0],
    ['up to 60 ms apart, storage taking up to 20 ms a call', 0, 20, 60],
  ])(
    'one message sent twice %s, 150 times: both hear that message',
    async (_name, together, slow, late) => {
      const { id, client } = await newChat();
      const heard: string[] = [];
      for (let i = 0; i < 150; i += 1) {
        const photos = [await photo(client)];
        const key = randomUUID();
        Object.assign(storage, { together, slow });
        const again = pause(Math.random() * late).then(() => send(client, photos, key));
        const [first, second] = await Promise.all([send(client, photos, key), again]);
        Object.assign(storage, { together: 0, slow: 0 });
        const one = first.body.id === second.body.id ? 'one message' : 'not one message';
        heard.push(`${says(first)}, ${says(second)}, ${one}`);
      }
      expect(times(heard)).toEqual({ '201 sent, 201 sent, one message': 150 });
      expect(await told(id)).toEqual([150, 150, 150]);
    },
    120_000,
  );

  // 4 seconds: longer than a claim is young, so only the row says that the first try still works. 6 seconds: longer
  // than the 5 that a transaction of Prisma lasts unless it is told otherwise.
  it.each([
    [true, 4_000],
    [false, 200],
    [false, 6_000],
  ])(
    'the second try comes while the first still copies; the first is saved: %s, after %s ms',
    async (stands, wait) => {
      const { id, client } = await newChat();
      const [photos, key] = [[await photo(client)], randomUUID()];
      let second: Promise<Answer> | undefined;
      const run = async () => {
        second = send(client, photos, key);
        await pause(wait);
        if (!stands) storage.down = /^copy/;
      };
      storage.meanwhile = { at: /^copy/, run };
      const first = await send(client, photos, key);
      const other = await second;
      if (stands) {
        expect([first.status, other?.status, other?.body.id]).toEqual([201, 201, first.body.id]);
      } else {
        expect([first, other]).toEqual([NO_STORAGE, bad('key_used')]);
        expect(await told(id)).toEqual([0, 0, 0]);
        storage.down = null;
        expect((await send(client, [await photo(client)], key)).status).toBe(201);
      }
      expect(await told(id)).toEqual([1, 1, 1]);
    },
  );

  it('the second try comes when the first has its claim and not yet its row', async () => {
    const { id, client } = await newChat();
    const [photos, key] = [[await photo(client)], randomUUID()];
    const prisma = cast<{ $transaction: Transaction }>(db);
    const real = prisma.$transaction.bind(db);
    let second: Promise<Answer> | undefined;
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (run, options) => {
      second = send(client, photos, key);
      await pause(400);
      return real(run, options);
    });
    const first = await send(client, photos, key);
    const other = await second;
    expect([first.status, other?.status, other?.body.id]).toEqual([201, 201, first.body.id]);
    expect([await told(id), copies(photos)]).toEqual([[1, 1, 1], [true]]);
  });

  it('three photos sent in two orders under two keys, 120 times: neither waits for the other', async () => {
    const { id, client } = await newChat();
    const heard: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      const photos = [await photo(client), await photo(client), await photo(client)];
      storage.together = 2;
      const both = [send(client, photos), send(client, [...photos].reverse())];
      const answers = await Promise.all(both);
      storage.together = 0;
      heard.push(answers.map(says).sort().join(', '));
    }
    expect(times(heard)).toEqual({ '201 sent, 422 messaging.photo.key_used': 120 });
    expect(await told(id)).toEqual([120, 120, 120]);
  }, 120_000);

  it('the row waits longer than its 15 seconds, for two tries at once: 503, and nothing is left', async () => {
    const { id, client } = await newChat();
    const [photos, key] = [[await photo(client)], randomUUID()];
    let tries: Promise<Answer[]> | undefined;
    const hold = async (tx: Pick<typeof db, '$queryRaw'>) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;
      storage.together = 2;
      tries = Promise.all([send(client, photos, key), send(client, photos, key)]);
      await pause(17_000);
    };
    await db.$transaction(hold, { timeout: 30_000 });
    expect(await tries).toEqual([NO_STORAGE, NO_STORAGE]);
    storage.together = 0;
    expect([await told(id), copies(photos)]).toEqual([[0, 0, 0], [false]]);
    await job();
    expect(both(photos).filter((file) => files.has(file))).toEqual([]);
    expect((await send(client, [await photo(client)], key)).status).toBe(201);
    expect(await told(id)).toEqual([1, 1, 1]);
  }, 60_000);

  it('a save names who may still write: the look has no default', () => {
    // A parameter with a default does not count.
    expect(ChatPhotosService.prototype.save).toHaveLength(5);
  });

  type Side = 'client' | 'coach' | 'team';
  type Pair = { id: string; me: string; other: string };
  const block = (blocker_id: string, blocked_id: string) =>
    db.userBlock.create({ data: { blocker_id, blocked_id } });
  const gone = (id: string) => db.user.update({ where: { id }, data: { deleted_at: new Date() } });
  const BLOCKED = [403, 'BLOCKED', 'Messages cannot be sent to blocked users'];
  const NO_CLIENT = [404, 'Not Found', 'Client not found'];
  const NO_COACH = [409, 'NO_COACH_ASSIGNED', expect.any(String)];
  /** What happens, and what the coach side and the client hear: the words the routes have for it. */
  const events: Array<[string, (chat: Pair) => Promise<unknown>, unknown[], unknown[]]> = [
    ['the sender blocks', ({ me, other }) => block(me, other), BLOCKED, BLOCKED],
    ['the other person blocks', ({ me, other }) => block(other, me), BLOCKED, BLOCKED],
    [
      'the client moves to another coach',
      ({ id }) => db.user.update({ where: { id }, data: { coach_id: N } }),
      NO_CLIENT,
      NO_CLIENT,
    ],
    ['the account of the client is gone', ({ id }) => gone(id), NO_CLIENT, NO_COACH],
    ['the account of the coach is gone', () => gone(H), NO_CLIENT, NO_COACH],
  ];
  const cases = events.flatMap(([name, run, coachSide, clientSide]) =>
    (['client', 'coach', 'team'] as const).flatMap((by) =>
      (['read', 'copied'] as const).map((at) => {
        const wanted = by === 'client' ? clientSide : coachSide;
        return { name, by, at, run, wanted };
      }),
    ),
  );
  it.each<{
    name: string;
    by: Side;
    at: 'read' | 'copied';
    run: (chat: Pair) => Promise<unknown>;
    wanted: unknown[];
  }>([
    ...cases,
    {
      name: 'the team member loses the client',
      by: 'team',
      at: 'copied',
      run: ({ id }) => db.subCoachAssignment.deleteMany({ where: { client_id: id } }),
      wanted: NO_CLIENT,
    },
  ])(
    '$name while a photo of the $by is $at: refused, nothing is saved, nobody is told',
    async ({ by, at, run, wanted }) => {
      const chat = await newChat();
      const [who, other] = [chat[by], by === 'client' ? H : chat.id];
      const photos = [await photo(who), await photo(who)];
      storage.meanwhile = {
        at: at === 'read' ? /^read/ : new RegExp(`^copy ${photos[1].key}`),
        run: () => run({ id: chat.id, me: who.id, other }),
      };
      const { status, body } = await send(who, photos);
      await db.user.update({ where: { id: H }, data: { deleted_at: null } });
      expect(storage.meanwhile).toBeNull();
      expect([status, body.error, body.message]).toEqual(wanted);
      expect(await told(chat.id)).toEqual([0, 0, 0]);
      expect(copies(photos)).toEqual(at === 'read' ? [false, false] : [true, true]);
      await job();
      expect(copies(photos)).toEqual([false, false]);
    },
  );

  it.each(
    events.flatMap(([name, run, coachSide, clientSide]) => [
      { name, run, by: 'client' as const, wanted: clientSide },
      { name, run, by: 'coach' as const, wanted: coachSide },
    ]),
  )(
    '$name while a second try of the $by waits for the first: both hear the same refusal',
    async ({ by, run, wanted }) => {
      const chat = await newChat();
      const [who, other] = [chat[by], by === 'client' ? H : chat.id];
      const [photos, key] = [[await photo(who)], randomUUID()];
      let second: Promise<Answer> | undefined;
      const copying = async () => {
        second = send(who, photos, key);
        await held();
        await run({ id: chat.id, me: who.id, other });
      };
      storage.meanwhile = { at: /^copy/, run: copying };
      const answers = [await send(who, photos, key), await second];
      await db.user.update({ where: { id: H }, data: { deleted_at: null } });
      const heard = answers.map((a) => [a?.status, a?.body.error, a?.body.message]);
      expect(heard).toEqual([wanted, wanted]);
      expect(await told(chat.id)).toEqual([0, 0, 0]);
      await job();
      expect(copies(photos)).toEqual([false]);
    },
  );

  // LO-PAUSED-B-1: my own cases, never merged.
  it('LO1 a hundred presses of four tries each, and the chat closes at some moment: one message told once, or none and one reason', async () => {
    const seen: Record<string, Record<string, number>> = {};
    for (let n = 0; n < 100; n++) {
      const [name, run, coachSide, clientSide] = events[n % events.length];
      const by = n % 2 ? ('client' as const) : ('coach' as const);
      const chat = await newChat();
      const [who, other] = [chat[by], by === 'client' ? H : chat.id];
      const [photos, key] = [[await photo(who)], randomUUID()];
      storage.slow = 30;
      const at = Math.random() * 160;
      const closes = pause(at).then(() => run({ id: chat.id, me: who.id, other }));
      const tries = Array.from({ length: 4 }, async () => {
        await pause(Math.random() * 60);
        return send(who, photos, key);
      });
      const answers = await Promise.all(tries);
      await closes;
      await db.user.update({ where: { id: H }, data: { deleted_at: null } });
      storage.slow = 0;
      const list = answers.map(says);
      const wanted = by === 'client' ? clientSide : coachSide;
      const reason = `${wanted[0]} ${wanted[1]}`;
      const sent = list.filter((s) => s === '201 sent').length;
      // A client who moved writes to the new coach from then on: these uploads are used for that chat.
      const moved = by === 'client' && /moves/.test(name);
      const allowed = [
        '201 sent',
        reason,
        ...(moved ? ['422 messaging.photo.key_used', '409 messaging.idempotency_key_reused'] : []),
      ];
      if (list.some((s) => !allowed.includes(s)))
        throw new Error(`${name} ${by} ${at}: ${list.join(' | ')}`);
      const rows = await db.coachMessage.count({ where: { client_id: chat.id } });
      expect([
        name,
        by,
        rows,
        new Set(answers.filter((a) => a.status === 201).map((a) => a.body.id)).size,
      ]).toEqual([...[name, by, sent ? 1 : 0, sent ? 1 : 0]]);
      const t = (seen[`${name}, ${by}`] ??= {});
      for (const one of list) t[one] = (t[one] ?? 0) + 1;
    }
    process.stdout.write(`LO1 ${JSON.stringify(seen, null, 1)}\n`);
  }, 240_000);

  it('LO2 the first try fails at storage while the chat is open: the second hears that these uploads are used, and new ones land once', async () => {
    const { id, coach } = await newChat();
    const [photos, key] = [[await photo(coach)], randomUUID()];
    storage.down = /^copy/;
    const two = await Promise.all([send(coach, photos, key), send(coach, photos, key)]);
    storage.down = null;
    expect(two.map(says).sort()).toEqual([
      '422 messaging.photo.key_used',
      '503 messaging.photo.storage_unavailable',
    ]);
    expect((await send(coach, [await photo(coach)], key)).status).toBe(201);
    expect(await told(id)).toEqual([1, 1, 1]);
  });

  it('LO3 the words of a block are the same for both people, and name nobody', async () => {
    const heard: unknown[] = [];
    for (const by of ['client', 'coach'] as const)
      for (const first of [true, false]) {
        const chat = await newChat();
        const [who, other] = [chat[by], by === 'client' ? H : chat.id];
        const [photos, key] = [[await photo(who)], randomUUID()];
        let second: Promise<Answer> | undefined;
        storage.meanwhile = {
          at: /^copy/,
          run: async () => {
            second = send(who, photos, key);
            await held();
            await (first ? block(who.id, other) : block(other, who.id));
          },
        };
        for (const a of [await send(who, photos, key), await second])
          heard.push([
            a?.status,
            Object.keys(a?.body ?? {}).sort(),
            a?.body.error,
            a?.body.message,
            a?.body.code,
          ]);
      }
    expect(new Set(heard.map((h) => JSON.stringify(h))).size).toBe(1);
    process.stdout.write(`LO3 ${JSON.stringify(heard[0])}\n`);
  });
});
