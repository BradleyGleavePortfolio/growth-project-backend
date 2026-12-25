/** LO lens, round 1: attacks on the upload links and the rules of a chat photo. Throwaway. */
import {
  bucket,
  copies,
  files,
  JPEG,
  type Json,
  LINK_DIES,
  type Person,
  storage,
  supabase,
  chatPhotoWorld,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import {
  CommunityImageStore,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { type ChatPhotoInput, ChatPhotosService } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Write = Parameters<ChatPhotosService['save']>[3];

(DB_URL ? describe : describe.skip)('LO attack on chat photos', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, N, server, newChat, call, link, photo, ledger, coachOf } = world;
  const service = () =>
    cast<{ get: (t: unknown) => ChatPhotosService }>(server.app).get(ChatPhotosService);
  const answerOf = (work: Promise<unknown>) =>
    work.then(
      () => 'saved',
      (err: unknown) =>
        err instanceof HttpException
          ? `${err.getStatus()} ${String((err.getResponse() as Json).code)}`
          : `raw ${String((err as Error).message)}`,
    );
  const save = (
    who: Person,
    photos: ChatPhotoInput[],
    words: string | null = null,
    more: Json = {},
    before: () => Promise<unknown> = async () => undefined,
  ) => {
    const chat = { coach_id: H, client_id: who.id, sender_id: who.id };
    const write: Write = async (tx, made) => {
      await before();
      return tx.coachMessage.create({ data: { ...chat, ...made, ...more } });
    };
    return answerOf(service().save(who.id, photos, words, write));
  };
  const job = () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    return new VoiceErasureService(cast(db), voice, cast(images));
  };
  const cron = async () => {
    const later = new Date(LINK_DIES * 1000 + 600_000);
    while ((await job().retryDue(later)).completed > 0);
  };

  // Who may write words gets a link, who may not gets none, whatever block stands.
  it.each([
    ['no block', null],
    ['the client blocked the head coach', (c: string, _t: string) => [c, H]],
    ['the head coach blocked the client', (c: string, _t: string) => [H, c]],
    ['the client blocked the team member', (c: string, t: string) => [c, t]],
    ['the team member blocked the client', (c: string, t: string) => [t, c]],
  ] as Array<[string, null | ((c: string, t: string) => string[])]>)(
    'A1 link and words answer alike: %s',
    async (_name, pair) => {
      const { id, client, coach, team } = await newChat();
      if (pair) {
        const [blocker_id, blocked_id] = pair(id, team.id);
        await db.userBlock.create({ data: { blocker_id, blocked_id } });
      }
      const stranger = coachOf(N, id);
      const seen = [];
      const words = [];
      for (const who of [client, coach, team, stranger]) {
        seen.push((await link(who)).status);
        words.push((await call(who, 'POST', who.chat, { body: 'Hi' })).status);
      }
      if (pair) await db.userBlock.deleteMany({ where: { OR: [{ blocker_id: id }, { blocked_id: id }] } });
      console.log(`A1 ${_name}: links ${seen.join(' ')} words ${words.join(' ')}`);
      expect(seen).toEqual(words);
    },
  );

  it('A2 bodies that are not one JPEG of up to 10 MB get no link', async () => {
    const { client } = await newChat();
    storage.calls = [];
    const path = '/messages/photos/upload-url';
    const bodies: object[] = [
      {},
      { mime: 'image/jpeg' },
      { mime: 'image/jpeg', size_bytes: 0 },
      { mime: 'image/jpeg', size_bytes: 10_485_761 },
      { mime: 'image/jpeg', size_bytes: 1.5 },
      { mime: 'image/jpeg', size_bytes: '5' },
      { mime: 'image/heic', size_bytes: 5 },
      { mime: 'image/jpeg', size_bytes: 5, owner: H },
    ];
    const answers = [];
    for (const body of bodies) answers.push((await call(client, 'POST', path, body)).status);
    expect(answers).toEqual(bodies.map(() => 400));
    expect(storage.calls).toEqual([]);
    expect((await call(client, 'POST', path, { mime: 'image/jpeg', size_bytes: 10_485_760 })).status).toBe(201);
  });

  it('A3 the ledger refuses the row: no link leaves the server', async () => {
    const { client } = await newChat();
    const spy = jest
      .spyOn(db.communityVoiceErasure, 'upsert')
      .mockImplementationOnce(cast(() => Promise.reject(new Error('database away'))));
    const { status, body } = await link(client);
    spy.mockRestore();
    expect([status, JSON.stringify(body).includes('upload')]).toEqual([500, true]);
    expect(body.upload_url).toBeUndefined();
    expect(body.key).toBeUndefined();
  });

  it('A4 the send routes of this head refuse photos and save nothing', async () => {
    const { id, client, coach } = await newChat();
    const photos = [await photo(client)];
    for (const who of [client, coach]) {
      const sent = { body: 'Look', photos, client_message_id: randomUUID() };
      expect((await call(who, 'POST', who.chat, sent)).status).toBe(400);
    }
    expect(await db.coachMessage.count({ where: { client_id: id } })).toBe(0);
  });

  it('A5 storage answers the read with an error page: 503, and the photo is kept', async () => {
    const { client } = await newChat();
    const photos = [await photo(client)];
    const page = new Response('{"statusCode":"503","error":"Slow down"}', { status: 503 });
    jest.spyOn(global, 'fetch').mockImplementationOnce(async () => page);
    const answer = await save(client, photos);
    console.log(`A5 answer ${answer}, file kept ${files.has(photos[0].key)}`);
    expect([answer, files.has(photos[0].key)]).toEqual(['503 messaging.photo.storage_unavailable', true]);
  });

  it('A6 the server stops between the copy and the commit: the copy of a photo never sent goes', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const gone = jest
      .spyOn(db.coachMessageCard, 'count')
      .mockImplementationOnce(cast(() => Promise.reject(new Error('database away'))));
    const prisma = cast<{ $transaction: (run: (tx: unknown) => Promise<unknown>, o: object) => Promise<unknown> }>(db);
    const real = prisma.$transaction.bind(db);
    jest.spyOn(prisma, '$transaction').mockImplementationOnce((run, o) =>
      real((tx) => run(tx).then(() => Promise.reject(new Error('stopped'))), o),
    );
    const answer = await save(client, photos);
    gone.mockRestore();
    const rows = await ledger([sentImageKey(photos[0].key)]);
    await cron();
    const saved = await db.coachMessage.count({ where: { client_id: id } });
    console.log(`A6 answer ${answer}, messages ${saved}, ledger rows ${rows.length}, copy after the cron ${copies(photos)}`);
    expect([saved, copies(photos)]).toEqual([0, [false]]);
  });

  it('A7 a failed first send and a second one in flight: the photos of the saved message stay', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const [one, two] = photos.map((p) => p.key);
    const more = { client_message_id: randomUUID() };
    let open = () => undefined as void;
    const gate = new Promise<void>((go) => (open = go));
    let there = () => undefined as void;
    const ready = new Promise<void>((go) => (there = go));
    const second = save(client, photos, null, more, () => (there(), gate));
    await ready; // the second try has passed every check
    storage.down = new RegExp(`^copy ${two}`);
    storage.meanwhile = {
      at: new RegExp(`^remove .*${sentImageKey(one)}`),
      run: async () => {
        storage.meanwhile = {
          at: new RegExp(`^info ${sentImageKey(one)}`),
          run: async () => {
            storage.down = null;
            open();
            await second;
          },
        };
      },
    };
    const first = await save(client, photos, null, more);
    const answers = [first, await second];
    const rows = await ledger(photos.map((p) => sentImageKey(p.key)));
    const before = copies(photos);
    await cron();
    const saved = await db.coachMessage.count({ where: { client_id: id } });
    console.log(
      `A7 answers ${answers.join(' / ')}, messages ${saved}, copies ${before} then ${copies(photos)}, open rows ${rows.filter((r) => !r.completed_at).length}`,
    );
    expect([saved, copies(photos)]).toEqual([1, [true, true]]);
  });

  it('A8 the same send again while the first is still copying: one message, nobody stuck', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = { client_message_id: randomUUID() };
    let again: Promise<string> = Promise.resolve('');
    storage.meanwhile = {
      at: new RegExp(`^copy ${photos[0].key}`),
      run: async () => {
        again = save(client, photos, null, more);
        await new Promise((r) => setTimeout(r, 300));
      },
    };
    const first = await save(client, photos, null, more);
    const second = await again;
    console.log(`A8 ${first} / ${second}`);
    expect(first).toBe('saved');
    expect(second).toMatch(/raw .*Unique constraint|key_used/s);
    expect([await db.coachMessage.count({ where: { client_id: id } }), copies(photos)]).toEqual([1, [true]]);
    expect((await ledger([sentImageKey(photos[0].key)])).length).toBe(0);
  });

  it('A9 a refused second photo leaves the first usable: the send with a new second one goes', async () => {
    const { id, client } = await newChat();
    const [good, png] = [await photo(client), await photo(client)];
    files.set(png.key, { bytes: [0x89, 0x50, 0x4e, 0x47] });
    expect(await save(client, [good, png])).toBe('422 messaging.photo.not_jpeg');
    expect(await save(client, [good, await photo(client)])).toBe('saved');
    expect(await db.coachMessage.count({ where: { client_id: id } })).toBe(1);
  });

  it('A10 the upload of a sent photo goes when its link dies and the picture stays', async () => {
    const { client } = await newChat();
    const photos = [await photo(client)];
    expect(await save(client, photos, 'Look')).toBe('saved');
    await cron();
    expect([files.has(photos[0].key), copies(photos)]).toEqual([false, [true]]);
  });

  it('A11 what both thread reads of this head say of a photo card, with and without the cards switch', async () => {
    const { client, coach } = await newChat();
    const photos = [await photo(client)];
    expect(await save(client, photos, null)).toBe('saved');
    for (const on of [undefined, 'true']) {
      if (on) process.env.FEATURE_COACH_BROADCASTS = on;
      else delete process.env.FEATURE_COACH_BROADCASTS;
      for (const who of [client, coach]) {
        const { status, body } = await call(who, 'GET', who.chat);
        const [row] = cast<Array<{ body: string; card: unknown }>>(body);
        console.log(`A11 cards ${on ?? 'off'} ${who.role} ${status} body ${row.body} card ${row.card ? 'given' : 'null'} key ${JSON.stringify(row).includes('.sent.jpg')}`);
        expect(row.body).toBe('Photo');
      }
    }
    delete process.env.FEATURE_COACH_BROADCASTS;
  });

  it('A12 storage signs no page: each photo keeps its place; the store asks once for 300', async () => {
    const { client } = await newChat();
    const rows = [];
    for (let i = 0; i < 100; i++) {
      const own = Array.from({ length: 3 }, () => {
        const key = sentImageKey(
          `${client.id}/${randomUUID()}-${Date.now()}-${'a'.repeat(16)}-${'b'.repeat(32)}.jpg`,
        );
        files.set(key, JPEG);
        return { key, width: 3, height: 4, size_bytes: 5 };
      });
      rows.push({ id: randomUUID(), sender_id: client.id, card: { card_type: 'photo', snapshot: { photos: own, words: true } } });
    }
    storage.calls = [];
    const views = await service().views(cast(rows));
    expect([views.size, storage.calls.length]).toEqual([100, 1]);
    jest.spyOn(bucket, 'createSignedUrls').mockResolvedValueOnce(cast({ data: null, error: new Error('no') }));
    const none = await service().views(cast(rows.slice(0, 1)));
    expect([...none.values()]).toEqual([
      { photos: Array(3).fill({ url: null, width: 3, height: 4 }), expires_at: expect.any(String), words: true },
    ]);
  });
});
