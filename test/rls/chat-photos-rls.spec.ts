/**
 * CHAT-PHOTO-BE (#203-D117 op 1), first half: the upload links of the coach and client chat, and every rule of
 * src/messaging/chat-photos.ts on a live Postgres. The world is test/utils/chat-photo-world.ts. Runs in rls-live-tests.
 */
import {
  audit,
  bad,
  both,
  bucket,
  copies,
  files,
  JPEG,
  type Json,
  LINK_DIES,
  linkTo,
  NO_STORAGE,
  type Person,
  refused,
  storage,
  type Stored,
  supabase,
  chatPhotoWorld,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  CommunityImageStore,
  isAttachableMealKey,
  isPublishableImageKey,
  mintImageKey,
  mintMealImageKey,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { recordVoiceErasures, VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import {
  assertPhotoSend,
  chatPhotoErasures,
  type ChatPhotoInput,
  ChatPhotosService,
  isWordlessPhoto,
  photosOfCard,
} from '../../src/messaging/chat-photos';
import { ClientMessagingController } from '../../src/messaging/client-messaging.controller';
import { CoachMessagingController } from '../../src/messaging/coach-messaging.controller';
import { LOCATED } from '../community/images/jpeg-fixtures';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
type Write = Parameters<ChatPhotosService['save']>[3];
type Transaction = (run: (tx: unknown) => Promise<unknown>, options: object) => Promise<unknown>;

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: photos of the coach and client chat', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, S, N, said, server, person, coachOf, newChat, link, photo, ledger } = world;
  const service = () =>
    cast<{ get: (t: unknown) => ChatPhotosService }>(server.app).get(ChatPhotosService);

  /** What a route would answer: the saved row, or the refusal. */
  const answerOf = (work: Promise<unknown>) =>
    work.then(
      (body) => ({ status: 201, body }),
      (err: unknown) => {
        if (!(err instanceof HttpException)) throw err;
        return { status: err.getStatus(), body: err.getResponse() };
      },
    );
  /** Nothing closes these chats while a photo is saved. */
  const open = async () => undefined;
  /** Saves photos as a message of `who` in their chat with H. */
  const save = (
    who: Person,
    photos: ChatPhotoInput[],
    words: string | null = null,
    more: Json = {},
  ) => {
    const client_id = who.role === 'student' ? who.id : who.chat.split('/')[3];
    const chat = { coach_id: H, client_id, sender_id: who.id };
    const write: Write = (tx, made) =>
      tx.coachMessage.create({ data: { ...chat, ...made, ...more } });
    return answerOf(service().save(who.id, photos, words, write, open));
  };
  const messages = (client_id: string) =>
    db.coachMessage.findMany({ where: { client_id }, include: { card: true } });

  it('a link is good for one JPEG and 10 minutes, for this chat only', async () => {
    const { client, coach } = await newChat();
    for (const who of [client, coach]) {
      const { status, body } = await link(who);
      const key = String(body.key);
      const upload_url = `https://s.test/upload/${key}`;
      expect([status, body]).toEqual([201, { key, upload_url, expires_at: expect.any(String) }]);
      const life = Date.parse(String(body.expires_at)) - Date.now();
      expect(Math.abs(life - 600_000)).toBeLessThan(30_000);
      const [folder, name] = key.split('/');
      expect(folder).toBe(who.id);
      expect(isAttachableMealKey(key, who.id)).toBe(false);
      expect(isPublishableImageKey(key, who.id, name.slice(0, 36))).toBe(false);
      const [row] = await ledger([key], 'image_upload');
      expect(row).toMatchObject({ reason: 'upload_expiry', completed_at: null });
      expect(row.next_attempt_at.getTime()).toBeGreaterThan(LINK_DIES * 1000);
      expect((await link(who, who.chat, 'image/png')).status).toBe(400);
    }
    storage.down = /^link/;
    expect(await link(client)).toEqual(NO_STORAGE);
    const limit = (route: object, name: string) =>
      Reflect.getMetadata(`THROTTLER:LIMIT${name}`, route);
    expect(limit(ClientMessagingController.prototype.photoUploadUrl, 'default')).toBe(30);
    expect(limit(CoachMessagingController.prototype.photoUploadUrl, 'coach-messages')).toBe(30);
  });

  it('only who may write in the chat gets a link', async () => {
    const { id, client, coach, team } = await newChat();
    const [alone, other] = [await person('student', null), await person('student', H)];
    const cases: Array<[string, Person | null, string, number]> = [
      ['a team member', team, team.chat, 201],
      ['a foreign coach', coachOf(N, id), coach.chat, 404],
      ['a team member without this client', coachOf(S, other), coachOf(S, other).chat, 404],
      ['a client without a coach', { ...client, id: alone }, '/messages', 409],
      ['a team member on the client route', team, '/messages', 404],
      ['a client on the coach route', client, coach.chat, 403],
      ['nobody signed in', null, '/messages', 401],
      ['nobody signed in, the coach route', null, coach.chat, 401],
    ];
    const answers = [];
    for (const [name, who, chat] of cases)
      answers.push([name, who, chat, (await link(who, chat)).status]);
    expect(answers).toEqual(cases);
    expect((await link({ ...client, id: alone })).body.error).toBe('NO_COACH_ASSIGNED');
    await db.user.update({ where: { id }, data: { coach_id: N } });
    const later = [await link(coach), await link(team), await link(coachOf(N, id))];
    expect(later.map((a) => a.status)).toEqual([404, 404, 201]);
    expect(storage.calls.length).toBe(2);
  });

  it.each(['client', 'coach'])('a block by the %s: no link for either', async (by) => {
    const { id, client, coach } = await newChat();
    const [blocker_id, blocked_id] = by === 'client' ? [id, H] : [H, id];
    await db.userBlock.create({ data: { blocker_id, blocked_id } });
    for (const who of [client, coach]) {
      expect(await link(who)).toEqual(refused(403, 'messaging.blocked'));
    }
    expect(storage.calls).toEqual([]);
  });

  it('photos go with words only, under a message key', async () => {
    const client_message_id = randomUUID();
    const sends = [
      {},
      { client_message_id },
      { client_message_id, voice: {} },
      { client_message_id, card: {} },
    ];
    const answers = sends.map((send) => answerOf((async () => assertPhotoSend(send))()));
    const alone = refused(400, 'messaging.photo.not_alone');
    expect(await Promise.all(answers)).toEqual([
      refused(400, 'messaging.idempotency_key_invalid'),
      { status: 201, body: undefined },
      alone,
      alone,
    ]);
  });

  it.each<['client' | 'coach' | 'team', number, string | null, string]>([
    ['client', 1, 'Is this deep enough?', 'Is this deep enough?'],
    ['client', 3, null, '3 photos'],
    ['coach', 1, null, 'Photo'],
    ['team', 2, null, '2 photos'],
  ])(
    'saved by the %s, %i with words %s: stored as "%s", seen as links',
    async (side, n, words, body) => {
      const chat = await newChat();
      const photos: ChatPhotoInput[] = [];
      while (photos.length < n) photos.push(await photo(chat[side]));
      expect((await save(chat[side], photos, words)).status).toBe(201);
      const [row, ...others] = await messages(chat.id);
      const size = { width: 800, height: 600, size_bytes: JPEG.bytes.length };
      const stored = photos.map((p) => ({ key: sentImageKey(p.key), ...size }));
      expect(row).toMatchObject({ body, sender_id: chat[side].id });
      expect(row.card).toMatchObject({ card_type: 'photo', ref_id: null });
      expect(row.card?.snapshot).toEqual({ photos: stored, words: words !== null });
      expect([others, copies(photos)]).toEqual([[], photos.map(() => true)]);
      expect(isWordlessPhoto(row.card, row.sender_id)).toBe(words === null);
      expect(photosOfCard(row.card, row.sender_id)).toEqual(stored);
      const seen = (await service().views([row])).get(row.id);
      const urls = stored.map((p) => ({ url: linkTo(p.key), width: 800, height: 600 }));
      expect(seen).toEqual({ photos: urls, expires_at: expect.any(String), words: words !== null });
      expect(Math.abs(Date.parse(String(seen?.expires_at)) - Date.now() - 900_000)).toBeLessThan(
        30_000,
      );
    },
  );

  const erasure = async (target: string, completed_at: Date | null = null) => {
    const work = [{ kind: 'image_object' as const, target }];
    const [{ id }] = await recordVoiceErasures(db, work, 'author_delete');
    await db.communityVoiceErasure.update({ where: { id }, data: { completed_at } });
  };
  const put = (key: string, file: Stored) => void files.set(key, file);
  const silent = (at: RegExp) => void (storage.down = at);
  type Chat = Awaited<ReturnType<typeof newChat>> & { first: string };
  /** What is wrong with the second photo: spoils it, or gives the key that is sent in its place. */
  type Spoil = (key: string, chat: Chat) => unknown;
  it.each<[string, Spoil, ReturnType<typeof bad>]>([
    ['a key of a meal', (_key, { id }) => mintMealImageKey(id), bad('key_invalid')],
    ['a key of a space', (_key, { id }) => mintImageKey(id, randomUUID()), bad('key_invalid')],
    ['a key of the other person', async (_, c) => (await photo(c.coach)).key, bad('key_invalid')],
    ['a changed key', (key) => key.replace(/-.{4}/, '-0000'), bad('key_invalid')],
    ['the key of a copy', (key) => sentImageKey(key), bad('key_invalid')],
    ['the first key again', (_key, { first }) => first, bad('key_invalid')],
    [
      'a key of 11 minutes ago',
      async (_key, { client }) => {
        const then = Date.now() - 11 * 60_000;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => then);
        return (await photo(client).finally(() => clock.mockRestore())).key;
      },
      bad('key_invalid'),
    ],
    ['an open erasure of the copy', (key) => erasure(sentImageKey(key)), bad('key_used')],
    ['an open erasure of the upload', (key) => erasure(key), bad('key_used')],
    ['a finished erasure', (key) => erasure(key, new Date()), bad('key_used')],
    ['a copy in storage', (key) => put(sentImageKey(key), JPEG), bad('key_used')],
    ['a PNG named JPEG', (key) => put(key, { bytes: PNG }), bad('not_jpeg')],
    ['a PNG', (key) => put(key, { bytes: PNG, type: 'image/png' }), bad('not_jpeg')],
    ['a location', (key) => put(key, { bytes: LOCATED['GPS only in XMP'] }), bad('has_location')],
    ['10 MB and a byte', (key) => put(key, { ...JPEG, size: 10_485_761 }), bad('too_large')],
    ['a link never used', (key) => void files.delete(key), bad('missing')],
    ['no answer about a copy', () => silent(/^info .*\.sent\.jpg/), NO_STORAGE],
    ['no answer about the file', () => silent(/^info .*[0-9a-f]\.jpg/), NO_STORAGE],
    ['no answer to the read', () => silent(/^read/), NO_STORAGE],
    ['no answer to the copy', (key) => silent(new RegExp(`^copy ${key}`)), NO_STORAGE],
    [
      'an error page for the read',
      () => {
        const page = new Response('Slow down', { status: 503 });
        jest.spyOn(global, 'fetch').mockResolvedValueOnce(page);
      },
      NO_STORAGE,
    ],
    [
      'a storage that breaks off',
      () =>
        void jest.spyOn(bucket, 'createSignedUrl').mockRejectedValueOnce(new Error('broke off')),
      NO_STORAGE,
    ],
  ])('the second photo has %s: nothing is saved, nothing is published', async (_n, spoil, no) => {
    const chat = await newChat();
    const [first, second] = [await photo(chat.client), await photo(chat.client)];
    const instead = await spoil(second.key, { ...chat, first: first.key });
    if (typeof instead === 'string') put((second.key = instead), JPEG);
    const held = [...files.keys()];
    storage.calls = [];
    expect(await save(chat.client, [first, second])).toEqual(no);
    expect(await messages(chat.id)).toEqual([]);
    // Only a refused file is erased, and a photo that is not good here is never read.
    const why = JSON.stringify(no.body);
    const erased = /not_jpeg|has_location|too_large/.test(why) ? [second.key] : [];
    expect(held.filter((key) => !files.has(key))).toEqual(erased);
    // A copy that was made before the refusal is the erasure job's, in an hour.
    const extra = [...files.keys()].filter((key) => !held.includes(key));
    const claims = await ledger(extra);
    expect(claims.map((r) => [r.target, r.completed_at])).toEqual(extra.map((key) => [key, null]));
    for (const { next_attempt_at } of claims) {
      const hour = next_attempt_at.getTime() - Date.now();
      expect(Math.abs(hour - 3_600_000)).toBeLessThan(60_000);
    }
    const touched = storage.calls.filter((c) => /^(read|sign|copy|remove)/.test(c));
    if (why.includes('key_')) expect(touched).toEqual([]);
  });

  it.each([true, false])('one upload saved twice at the same moment, one key: %s', async (one) => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = one ? { client_message_id: randomUUID() } : {};
    storage.together = 2;
    const saves = [save(client, photos, null, more), save(client, photos, null, more)];
    const ends = await Promise.allSettled(saves);
    const lost = ends.find((end) => end.status === 'rejected' || end.value.status !== 201);
    // The second of one key fails on the row, of two keys on the claim: neither has published anything.
    if (one) expect(lost).toMatchObject({ reason: { code: 'P2002' } });
    else expect(lost).toMatchObject({ value: bad('key_used') });
    // One message, and its copy stays.
    expect([(await messages(id)).length, copies(photos)]).toEqual([1, [true]]);
    // The claim of the copy is closed with the message: the job leaves the copy alone, and it stays used.
    const claims = await ledger(both(photos));
    expect(claims.map((c) => [c.target, !!c.completed_at, c.last_error])).toEqual([
      [sentImageKey(photos[0].key), true, 'kept: its message was saved'],
    ]);
    expect(storage.calls.filter((c) => c.startsWith('copy')).length).toBe(1);
  });

  it.each([
    ['saved, but its answer was lost: the message stands with its photo', 201],
    ['the copies took too long: nothing is saved and the job erases the copies', 503],
  ])('%s', async (_name, status) => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const prisma = cast<{ $transaction: Transaction }>(db);
    const real = prisma.$transaction.bind(db);
    const closed = Object.assign(new Error('connection closed'), { code: 'P2028' });
    let limits = {};
    const ending: Transaction = async (run, options) => {
      limits = options;
      if (status === 201) await real(run, options);
      else await real(async (tx) => run(tx).then(() => Promise.reject(closed)), options);
      throw closed;
    };
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(ending);
    expect((await save(client, photos)).status).toBe(status);
    expect(limits).toEqual({ timeout: 15_000 });
    const good = status === 201;
    const [claim] = await ledger([sentImageKey(photos[0].key)]);
    expect([(await messages(id)).length, copies(photos)]).toEqual([good ? 1 : 0, [true]]);
    expect(!!claim.completed_at).toBe(good);
  });

  const copyOf = (owner: string) => {
    const key = sentImageKey(mintImageKey(owner, randomUUID()));
    put(key, JPEG);
    return { key, width: 1, height: 1, size_bytes: 1 };
  };
  const rowOf = (sender_id: string | null, snapshot: unknown, card_type = 'photo') => {
    const card = { card_type, snapshot: cast<Prisma.JsonObject>(snapshot) };
    return { id: randomUUID(), sender_id, card };
  };

  it('a page of 50 photo messages asks storage once, a page of words not at all', async () => {
    const words = { id: randomUUID(), sender_id: N, card: null };
    expect([await service().views([words]), storage.calls]).toEqual([new Map(), []]);
    const rows = Array.from({ length: 50 }, (_, i) => {
      const sender = i % 2 ? N : H;
      return rowOf(sender, { photos: [copyOf(sender), copyOf(sender)], words: true });
    });
    const urlsOf = async () =>
      [...(await service().views([words, ...rows])).values()].flatMap((view) =>
        cast<Array<{ url: string | null }>>(view.photos).map((p) => p.url),
      );
    const wanted = rows.flatMap((r) => photosOfCard(r.card, r.sender_id).map((p) => linkTo(p.key)));
    expect([await urlsOf(), storage.calls.length]).toEqual([wanted, 1]);
    // Storage does not sign one or all: each photo keeps its place, without a link.
    const [gone] = photosOfCard(rows[0].card, H);
    files.delete(gone.key);
    expect(await urlsOf()).toEqual([null, ...wanted.slice(1)]);
    const signed = new CommunityImageStore(cast(supabase)).createSignedDownloads([
      { key: gone.key, ownerId: H },
    ]);
    expect(await signed).toEqual(new Map());
    storage.down = /^sign-all/;
    expect(await urlsOf()).toEqual(wanted.map(() => null));
    jest.spyOn(bucket, 'createSignedUrls').mockRejectedValueOnce(new Error('broke off'));
    expect(await urlsOf()).toEqual(wanted.map(() => null));
  });

  it('a damaged card, or a key outside its sender folder: no view, no link, nothing to erase', async () => {
    const good = copyOf(N);
    const damaged = [
      rowOf(N, {}),
      rowOf(N, { photos: [], words: true }),
      rowOf(N, { photos: [good] }),
      rowOf(N, { photos: [good, good, good, good], words: true }),
      rowOf(N, { photos: [{ ...good, width: 'wide' }], words: true }),
      rowOf(N, { photos: [copyOf(H)], words: false }),
      rowOf(N, { photos: [good, { ...good, key: mintImageKey(N, randomUUID()) }], words: true }),
      rowOf(N, { photos: [{ ...good, key: `${N}/../${good.key}` }], words: true }),
      rowOf(null, { photos: [good], words: true }),
      rowOf(N, { photos: [good], words: true }, 'share'),
    ];
    for (const { card, sender_id } of damaged) {
      expect(photosOfCard(card, sender_id)).toEqual([]);
      expect(chatPhotoErasures(card, sender_id)).toEqual([]);
      expect(isWordlessPhoto(card, sender_id)).toBe(false);
    }
    expect(await service().views(damaged)).toEqual(new Map());
    // The store itself holds each key against its owner too.
    const store = new CommunityImageStore(cast(supabase));
    expect(await store.createSignedDownloads([{ key: good.key, ownerId: H }])).toEqual(new Map());
    expect(storage.calls).toEqual([]);
  });

  it('a deleted message: both files of each photo go, now or by the 10-minute job, and stay used', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const unsent = await photo(client);
    await save(client, photos);
    expect(await save(client, photos)).toEqual(bad('key_used'));
    const [{ card }] = await messages(id);
    const work = chatPhotoErasures(card, id);
    expect(work.map((w) => w.target).sort()).toEqual(both(photos));
    storage.down = new RegExp(`^remove .*${photos[1].key}`);
    await service().erase(await recordVoiceErasures(db, work, 'author_delete'));
    expect(both(photos).filter((key) => files.has(key))).not.toEqual([]);
    storage.down = null;
    // What storage refused stays open; so is the erasure of every upload, sent or not, once its link is dead.
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    const job = new VoiceErasureService(cast(db), voice, cast(images));
    const later = new Date(LINK_DIES * 1000 + 600_000);
    while ((await job.retryDue(later)).completed > 0);
    expect(both([...photos, unsent]).filter((key) => files.has(key))).toEqual([]);
    photos.forEach((p) => put(p.key, JPEG));
    expect(await save(client, photos)).toEqual(bad('key_used'));
  });

  it('no answer and no log line of all the above holds a key', () => {
    const logs = said.filter((text) => text.startsWith('log: '));
    expect(logs).toContainEqual(expect.stringContaining('broke off'));
    expect(said.filter((text) => text.includes('.jpg'))).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });
});
