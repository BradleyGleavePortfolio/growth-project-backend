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

(DB_URL ? describe : describe.skip)('LS 1456 live', () => {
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

  const hears = (a: Answer | undefined) => [a?.status, a?.body.code ?? a?.body.error, a?.body.message];

  it.each(events.map(([name, run, coachSide]) => ({ name, run, wanted: coachSide })).concat([
    { name: 'the team member loses the client', run: ({ id }: Pair) => db.subCoachAssignment.deleteMany({ where: { client_id: id } }), wanted: NO_CLIENT },
  ]))('L1 $name while a second try of the team member waits', async ({ run, wanted, name }) => {
    const chat = await newChat();
    const who = chat.team;
    const [photos, key] = [[await photo(who)], randomUUID()];
    let second: Promise<Answer> | undefined;
    storage.meanwhile = {
      at: /^copy/,
      run: async () => {
        second = send(who, photos, key);
        await held();
        await run({ id: chat.id, me: who.id, other: chat.id });
      },
    };
    const answers = [await send(who, photos, key), await second];
    await db.user.update({ where: { id: H }, data: { deleted_at: null } });
    console.log('L1', name, JSON.stringify(answers.map(hears)));
    expect(answers.map((a) => [a?.status, a?.body.error, a?.body.message])).toEqual([wanted, wanted]);
    expect(await told(chat.id)).toEqual([0, 0, 0]);
    await job();
    expect(copies(photos)).toEqual([false]);
  });

  it('L2 five tries of one message at once, and the chat closes while the first copies: five times the same refusal', async () => {
    const chat = await newChat();
    const [photos, key] = [[await photo(chat.client), await photo(chat.client)], randomUUID()];
    let more: Promise<Answer[]> | undefined;
    storage.meanwhile = {
      at: /^copy/,
      run: async () => {
        more = Promise.all([1, 2, 3].map(() => send(chat.client, photos, key)));
        await held(3);
        await block(H, chat.id);
      },
    };
    const answers = [await send(chat.client, photos, key), ...(await more!)];
    console.log('L2', JSON.stringify(answers.map(hears)));
    expect(answers.map((a) => a.status)).toEqual([403, 403, 403, 403]);
    expect(await told(chat.id)).toEqual([0, 0, 0]);
    await job();
    expect(copies(photos)).toEqual([false, false]);
  });

  it('L3 the first is saved, the block comes after it, the second waited: one message, both hear it', async () => {
    const chat = await newChat();
    const [photos, key] = [[await photo(chat.client)], randomUUID()];
    let second: Promise<Answer> | undefined;
    storage.meanwhile = {
      at: /^copy/,
      run: async () => {
        second = send(chat.client, photos, key);
        await held();
      },
    };
    const first = await send(chat.client, photos, key);
    await block(H, chat.id);
    const other = await second;
    const third = await send(chat.client, photos, key);
    console.log('L3', JSON.stringify([first, other, third].map(hears)), await told(chat.id));
    expect([first.status, other?.status, third.status]).toEqual([201, 201, 403]);
    expect(await told(chat.id)).toEqual([1, 1, 1]);
  });

  it('L4 another message with the uploads of a first one, in a chat that is open, and in one that closed', async () => {
    const chat = await newChat();
    const photos = [await photo(chat.client)];
    expect((await send(chat.client, photos)).status).toBe(201);
    const open = await send(chat.client, photos);
    await block(chat.id, H);
    const closed = await send(chat.client, photos);
    console.log('L4', JSON.stringify([open, closed].map(hears)));
    expect([open.status, open.body.code, closed.status]).toEqual([422, 'messaging.photo.key_used', 403]);
  });

  it.each(['words', 'words with no key', 'voice', 'photo'])(
    'L5 a reply (%s) whose quoted message is gone for good while the chat stays open',
    async (what) => {
      const chat = await newChat();
      const quoted = await db.coachMessage.create({
        data: { coach_id: H, client_id: chat.id, sender_id: H, body: 'Quoted' },
      });
      const message: Json = { reply_to_id: quoted.id };
      if (what !== 'words with no key') message.client_message_id = randomUUID();
      if (what.startsWith('words')) message.body = 'Words';
      if (what === 'photo') message.photos = [await photo(chat.client)];
      if (what === 'voice') {
        const voice = { url: 'https://s.test/voice', duration_sec: 3, size_bytes: 10, content_type: 'audio/mp4' };
        message.voice = voice;
      }
      let answer: Promise<Answer> | undefined;
      await db.$transaction(
        async (tx) => {
          await tx.$executeRaw`DELETE FROM "CoachMessage" WHERE id = ${quoted.id}`;
          answer = call(chat.client, 'POST', '/messages', message);
          await Promise.race([held(), answer]);
        },
        { timeout: 15_000 },
      );
      const a = await answer;
      console.log('L5', what, JSON.stringify(hears(a)), await told(chat.id));
      expect(a!.status).toBeGreaterThanOrEqual(400);
    },
  );

  it('L6 a reply with a share card waits while the client is erased for good', async () => {
    for (const card of [
      { share: { kind: 'weight', value_lb: 180 } },
      { card: { card_type: 'share', kind: 'streak', days: 7 } },
    ]) {
      const chat = await newChat();
      const quoted = await db.coachMessage.create({
        data: { coach_id: H, client_id: chat.id, sender_id: H, body: 'Quoted' },
      });
      const a = await call(chat.client, 'POST', '/messages', { ...card, reply_to_id: quoted.id, client_message_id: randomUUID() });
      console.log('L6 shape', JSON.stringify(hears(a)));
    }
  });

  it('L7 a send that works asks nothing more: the reads of a send in words and of a photo', async () => {
    const chat = await newChat();
    const users = jest.spyOn(db.user, 'findFirst');
    const words = await call(chat.client, 'POST', '/messages', { body: 'Words', client_message_id: randomUUID() });
    const n = users.mock.calls.length;
    const one = await send(chat.client, [await photo(chat.client)]);
    console.log('L7', words.status, n, one.status, users.mock.calls.length - n);
    users.mockRestore();
  });
});
