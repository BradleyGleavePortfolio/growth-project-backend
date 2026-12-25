/**
 * CHAT-PHOTO-BE (#203-D117 op 1), second half: photos as messages of the coach and client chat, over the real routes:
 * send, read, quote, pin, inbox, edit and delete. The rules of a photo itself are held by chat-photos-rls.spec.ts.
 * The world is test/utils/chat-photo-world.ts. Runs in rls-live-tests.
 */
import {
  audit,
  bad,
  both,
  chatPhotoWorld,
  copies,
  files,
  JPEG,
  type Json,
  linkTo,
  NO_STORAGE,
  type Person,
  ping,
  push,
  refused,
  storage,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { sentImageKey } from '../../src/community/images/community-image-store';
import type { ChatPhotoInput } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

type Seen = { photos: Array<{ url: string | null }>; expires_at: string };
type Message = { id: string; body: string; card: { snapshot: Seen } | null; reply_to: Json | null };
const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: photo messages of a coach and a client', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, S, N, said, person, coachOf, newChat, call, photo, ledger } = world;

  const send = (who: Person | null, photos: unknown, more: Json = {}, chat = who?.chat) =>
    call(who, 'POST', `${chat}`, { photos, client_message_id: randomUUID(), ...more });
  const page = async (who: Person) =>
    cast<Message[]>((await call(who, 'GET', `${who.chat}?limit=50`)).body);
  const act = (who: Person, method: string, id: unknown, body?: object) =>
    call(who, method, `${who.chat}/${id}`, body);
  const saved = (client_id: string) => db.coachMessage.count({ where: { client_id } });
  /** Pushes, pings and audit rows of sends in this chat, once the last push had time to leave. */
  const told = async (client: string) => {
    await new Promise((done) => setTimeout(done, 150));
    const sent = audit.mock.calls.map(([row]) => row).filter((a) => a.action === 'messaging.sent');
    return [
      push.mock.calls.filter(([, p]) => p.threadId === client).length,
      ping.mock.calls.filter(([c, e]) => c.clientId === client && e === 'new-message').length,
      sent.filter((a) => [a.actorId, a.targetUserId].includes(client)).map((a) => a.metadata),
    ];
  };
  const ONCE = [1, 1, [expect.anything()]];

  it.each<['client' | 'coach' | 'team', number, string | null, string]>([
    ['client', 1, ' Is this deep enough? ', 'Is this deep enough?'],
    ['client', 3, null, '3 photos'],
    ['coach', 1, null, 'Photo'],
    ['coach', 3, 'Like this', 'Like this'],
    ['team', 2, null, '2 photos'],
  ])(
    'sent by the %s, %i with "%s": all three people of the chat see them',
    async (side, n, words, body) => {
      const chat = await newChat();
      const photos: ChatPhotoInput[] = [];
      while (photos.length < n) photos.push(await photo(chat[side]));
      const sent = await send(chat[side], photos, words === null ? {} : { body: words });
      const seen = photos.map((p) => ({
        url: linkTo(sentImageKey(p.key)),
        width: 800,
        height: 600,
      }));
      const own = words !== null;
      const snapshot = { photos: seen, expires_at: expect.any(String), words: own };
      const card = { card_type: 'photo', ref_id: null, snapshot };
      expect(sent).toMatchObject({ status: 201, body: { body, sender_id: chat[side].id } });
      expect(sent.body.card).toEqual(card);
      for (const reader of [chat.client, chat.coach, chat.team]) {
        const [message, ...older] = await page(reader);
        expect([message.id, message.body, message.card]).toEqual([sent.body.id, body, card]);
        expect(older).toEqual([]);
      }
      const about = { message_kind: 'photo', photo_count: n, body_length: own ? body.length : 0 };
      expect(await told(chat.id)).toEqual([1, 1, [{ ...about, voice_duration_sec: null }]]);
    },
  );

  it('a photo as a reply, then quoted, pinned and in both inboxes: its line of words', async () => {
    const { id, client, coach } = await newChat();
    const first = await call(coach, 'POST', coach.chat, { body: 'Show me the plate' });
    const sent = await send(client, [await photo(client)], { reply_to_id: first.body.id });
    await call(coach, 'POST', coach.chat, { body: 'Good', reply_to_id: sent.body.id });
    const [answer, message] = await page(coach);
    expect(message.reply_to).toMatchObject({ id: first.body.id, preview: 'Show me the plate' });
    expect(answer.reply_to).toMatchObject({ id: sent.body.id, kind: 'text', preview: 'Photo' });
    await act(coach, 'POST', `${sent.body.id}/pin`);
    const pins = (await call(client, 'GET', '/messages/pins')).body.items;
    expect(pins).toEqual([expect.objectContaining({ id: sent.body.id, body: 'Photo' })]);
    await send(client, [await photo(client), await photo(client)]);
    for (const [who, path] of [
      [coach, '/coach/messages/inbox?limit=100'],
      [client, '/messages/inbox'],
    ] as const) {
      const { items } = (await call(who, 'GET', path)).body;
      const last_message = expect.objectContaining({ kind: 'text', preview: '2 photos' });
      expect(items).toContainEqual(expect.objectContaining({ client_id: id, last_message }));
    }
  });

  it('a page of 50 photo messages asks storage once; a damaged card is no card, its words stay', async () => {
    const { id, client, coach } = await newChat();
    await call(client, 'POST', '/messages', { body: 'Words' });
    expect([(await page(coach)).length, storage.calls]).toEqual([1, []]);
    const [{ key }] = [await photo(client)];
    const good = { key: sentImageKey(key), width: 1, height: 1, size_bytes: 1 };
    files.set(good.key, JPEG);
    for (let i = 0; i < 50; i += 1) {
      const snapshot = i ? { photos: [good], words: true } : { photos: [good] };
      const card = { create: { card_type: 'photo', snapshot } };
      await db.coachMessage.create({
        data: { coach_id: H, client_id: id, sender_id: id, body: 'Kept', card },
      });
    }
    for (const broadcasts of ['true', 'false']) {
      process.env.FEATURE_COACH_BROADCASTS = broadcasts;
      storage.calls = [];
      const rows = await page(coach);
      expect(rows.map((m) => m.body)).toEqual(rows.map(() => 'Kept'));
      const urls = rows.map((m) => m.card?.snapshot.photos[0].url);
      expect(urls).toEqual([...Array(49).fill(linkTo(good.key)), undefined]);
      expect([rows[49].card, storage.calls.length]).toEqual([null, 1]);
    }
    delete process.env.FEATURE_COACH_BROADCASTS;
  });

  it('the same send again, also with new uploads, answers the first message', async () => {
    const { id, client, coach } = await newChat();
    for (const who of [client, coach]) {
      const more = { client_message_id: randomUUID() };
      const [photos, anew] = [[await photo(who)], [await photo(who)]];
      const first = await send(who, photos, more);
      const { snapshot } = cast<{ card: { snapshot: Seen } }>(first.body).card;
      for (const again of [await send(who, photos, more), await send(who, anew, more)]) {
        const card = { snapshot: { photos: snapshot.photos } };
        expect(again).toMatchObject({ status: 201, body: { id: first.body.id, card } });
      }
      expect([...copies(photos), ...copies(anew)]).toEqual([true, false]);
    }
    expect(await told(id)).toEqual([2, 2, [expect.anything(), expect.anything()]]);
  });

  it.each([true, false])('one upload sent twice at the same moment, one key: %s', async (one) => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = one ? { client_message_id: randomUUID() } : {};
    storage.together = 2;
    const answers = await Promise.all([send(client, photos, more), send(client, photos, more)]);
    const [won, other] = answers.sort((a, b) => a.status - b.status);
    if (one) expect([other.status, other.body.id]).toEqual([201, won.body.id]);
    else expect([won.status, other]).toEqual([201, bad('key_used')]);
    expect([await saved(id), copies(photos), await told(id)]).toEqual([1, [true], ONCE]);
  });

  it('a send that finds its photo used by its own earlier try answers that message', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = { client_message_id: randomUUID() };
    let first: Json = {};
    const run = async () => (first = (await send(client, photos, more)).body);
    storage.meanwhile = { at: /^info .*\.sent\.jpg/, run };
    const second = await send(client, photos, more);
    expect([second.status, second.body.id]).toEqual([201, first.id]);
    expect([await saved(id), await told(id)]).toEqual([1, ONCE]);
  });

  const VOICE = { url: 'https://s.test/v.m4a', duration_sec: 1, size_bytes: 1 };
  const voice = { ...VOICE, content_type: 'audio/mp4' };
  type Refusal = [string, (p: ChatPhotoInput) => unknown, Json, number, string];
  it.each<Refusal>([
    ['no photo', () => [], {}, 400, ''],
    ['four photos', (p) => [p, p, p, p], {}, 400, ''],
    ['a photo that is nothing', () => [null], {}, 400, ''],
    ['a photo that is a list', () => [[]], {}, 400, ''],
    ['no key', (p) => [{ ...p, key: undefined }], {}, 400, ''],
    ['a key of 201 signs', (p) => [{ ...p, key: 'k'.repeat(201) }], {}, 400, ''],
    ['photos that are no list', (p) => p, {}, 400, ''],
    ...['width', 'height'].flatMap((side) =>
      [undefined, 0, 1.5, 10_001].map(
        (n): Refusal => [`a ${side} of ${n}`, (p) => [{ ...p, [side]: n }], {}, 400, ''],
      ),
    ),
    ['a size of its own', (p) => [{ ...p, size_bytes: 1 }], {}, 400, ''],
    ['a voice note', (p) => [p], { voice }, 400, 'photo.not_alone'],
    [
      'no message key',
      (p) => [p],
      { client_message_id: undefined },
      400,
      'idempotency_key_invalid',
    ],
    ['one photo twice', (p) => [p, p], {}, 422, 'photo.key_invalid'],
    ['no answer of storage', (p) => [p], {}, 503, 'photo.storage_unavailable'],
  ])(
    '%s: refused, nothing is saved and nobody is told',
    async (_name, photosOf, more, wanted, code) => {
      const { id, client, coach } = await newChat();
      for (const who of [client, coach]) {
        const one = await photo(who);
        if (wanted === 503) storage.down = /^info/;
        const { status, body } = await send(who, photosOf(one), more);
        expect([status, body.code ?? '']).toEqual([wanted, code && `messaging.${code}`]);
        storage.down = null;
        expect([await saved(id), copies([one]), await told(id)]).toEqual([0, [false], [0, 0, []]]);
      }
    },
  );

  it('a card beside photos is refused, and after a 503 new uploads go under the same key', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = { client_message_id: randomUUID() };
    const alone = refused(400, 'messaging.photo.not_alone');
    expect(await send(client, photos, { ...more, card: { type: 'share' } })).toEqual(alone);
    storage.down = /^copy/;
    expect(await send(client, photos, more)).toEqual(NO_STORAGE);
    expect([await saved(id), await told(id)]).toEqual([0, [0, 0, []]]);
    storage.down = null;
    expect((await send(client, [await photo(client)], more)).status).toBe(201);
    expect(await told(id)).toEqual(ONCE);
  });

  it('uploads that ran out while the phone waited: refused, then sent anew as the same message', async () => {
    const { id, client } = await newChat();
    const more = { client_message_id: randomUUID(), body: 'Written in the gym' };
    const then = Date.now() - 11 * 60_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => then);
    const old = await photo(client).finally(() => clock.mockRestore());
    expect(await send(client, [old], more)).toEqual(bad('key_invalid'));
    expect((await send(client, [await photo(client)], more)).status).toBe(201);
    expect([await saved(id), copies([old]), await told(id)]).toEqual([1, [false], ONCE]);
  });

  it('nobody else sends', async () => {
    const { id, client, coach, team } = await newChat();
    const photos = [await photo(client)];
    const [alone, other] = [await person('student', null), await person('student', H)];
    storage.calls = [];
    const cases: Array<[string, Person | null, string, number]> = [
      ['a foreign coach', coachOf(N, id), coach.chat, 404],
      ['a team member without this client', coachOf(S, other), coachOf(S, other).chat, 404],
      ['a client without a coach', { ...client, id: alone }, '/messages', 409],
      ['a team member on the client route', team, '/messages', 404],
      ['a client on the coach route', client, coach.chat, 403],
      ['nobody signed in', null, '/messages', 401],
    ];
    const answers = [];
    for (const [name, who, chat] of cases) {
      answers.push([name, who, chat, (await send(who, photos, {}, chat)).status]);
    }
    expect(answers).toEqual(cases);
    expect([storage.calls, await saved(id)]).toEqual([[], 0]);
  });

  it.each(['client', 'coach'])(
    'a block by the %s after the link: no send, no page, no link',
    async (by) => {
      const { id, client, coach } = await newChat();
      await send(client, [await photo(client)]);
      const held = [await photo(client), await photo(coach)];
      const [blocker_id, blocked_id] = by === 'client' ? [id, H] : [H, id];
      await db.userBlock.create({ data: { blocker_id, blocked_id } });
      storage.calls = [];
      for (const [i, who] of [client, coach].entries()) {
        const { status, body } = await send(who, [held[i]]);
        expect([status, body.error]).toEqual([403, 'BLOCKED']);
        expect(await page(who)).toEqual([]);
      }
      expect([storage.calls, await saved(id), copies(held)]).toEqual([[], 1, [false, false]]);
    },
  );

  it('after the client changed coach, the former coach and their team see no photo', async () => {
    const { id, client, coach, team } = await newChat();
    await send(client, [await photo(client)]);
    await db.user.update({ where: { id }, data: { coach_id: N } });
    storage.calls = [];
    for (const who of [coach, team]) expect((await call(who, 'GET', who.chat)).status).toBe(404);
    expect([await page(coachOf(N, id)), storage.calls]).toEqual([[], []]);
  });

  it('the words of a photo can be changed; a photo without words cannot', async () => {
    const { client, coach } = await newChat();
    const worded = await send(client, [await photo(client)], { body: 'Is this deep?' });
    const bare = await send(client, [await photo(client)]);
    const edited = await act(client, 'PATCH', worded.body.id, { body: 'Is it deep enough?' });
    expect([edited.status, edited.body.body]).toEqual([200, 'Is it deep enough?']);
    const message = 'A photo without words cannot be edited. Delete it and send a new one instead.';
    for (const body of ['New words', '']) {
      const answer = await act(client, 'PATCH', bare.body.id, { body });
      expect(answer).toEqual(refused(400, 'messaging.not_editable', { message }));
    }
    const seen = (await page(coach)).map((m) => `${m.body} ${m.card?.snapshot.photos.length}`);
    expect(seen).toEqual(['Photo 1', 'Is it deep enough? 1']);
  });

  it.each([false, true])(
    'deleted for everyone by its author, storage silent: %s',
    async (silent) => {
      const { client, coach } = await newChat();
      const photos = [await photo(client), await photo(client)];
      const { id } = (await send(client, photos)).body;
      expect((await act(coach, 'DELETE', id)).status).toBe(403);
      expect(copies(photos)).toEqual([true, true]);
      if (silent) storage.down = /^remove/;
      expect((await act(client, 'DELETE', id)).status).toBe(200);
      const gone = expect.objectContaining({ id, deleted: true, body: null, card: null });
      expect([await page(client), await page(coach)]).toEqual([[gone], [gone]]);
      // Both files of each photo: gone now, or an open row for the 10-minute job.
      const left = both(photos).filter((key) => files.has(key));
      expect(left).toEqual(silent ? both(photos) : []);
      const work = await ledger(both(photos));
      expect(work.map((row) => [row.target, row.reason, !!row.completed_at])).toEqual(
        both(photos).map((key) => [key, 'author_delete', !silent]),
      );
      storage.calls = [];
      expect((await act(client, 'DELETE', id)).status).toBe(200);
      expect([storage.calls, await ledger(both(photos))]).toEqual([[], work]);
      const rows = audit.mock.calls.map(([a]) => a).filter((a) => a.targetId === id);
      expect(rows.map((a) => [a.action, a.metadata.message_kind])).toEqual([
        ['messaging.sent', 'photo'],
        ['messaging.deleted', 'photo'],
      ]);
    },
  );

  it('a delete that was saved is answered as done when the clean-up after it fails', async () => {
    const { client, coach } = await newChat();
    const photos = [await photo(client)];
    const { id } = (await send(client, photos)).body;
    const ledgerAway = jest
      .spyOn(db.communityVoiceErasure, 'updateMany')
      .mockImplementation(() => cast<never>(Promise.reject(new Error('database away'))));
    const { status } = await act(client, 'DELETE', id).finally(() => ledgerAway.mockRestore());
    expect([status, (await page(coach))[0].body]).toEqual([200, null]);
    expect(said).toContainEqual(expect.stringContaining('left open for the erasure job'));
    // The work was saved with the delete: the 10-minute job does it.
    const work = (await ledger(both(photos))).map((row) => [row.target, row.completed_at]);
    expect(work).toEqual(both(photos).map((key) => [key, null]));
  });

  it('no answer, log line, push, ping or audit row of all the above holds a key', () => {
    const heard = [push, ping, audit].map((m) => JSON.stringify(m.mock.calls));
    const links = /"url":"https:\/\/s\.test\/sign\/[^"]+"/g;
    const texts = [...said, ...heard].map((text) => text.replace(links, ''));
    expect(texts.filter((text) => text.startsWith('log: ')).length).toBeGreaterThan(0);
    expect(texts.filter((text) => text.includes('.jpg'))).toEqual([]);
  });
});
