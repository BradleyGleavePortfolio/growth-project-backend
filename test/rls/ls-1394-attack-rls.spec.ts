// @ts-nocheck
/** LS seat, round 1 of #1394: attacks on the photo rules of the coach and client chat. Never merge. */
import {
  bad, both, bucket, copies, files, JPEG, LINK_DIES, linkTo, NO_STORAGE, refused, storage, supabase, chatPhotoWorld,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { CommunityImageStore, mintImageKey, sentImageKey } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { ChatPhotosService, photosOfCard } from '../../src/messaging/chat-photos';
import { isCoachThreadOperationWhileLocked } from '../../src/checkout/dunning-v2/dunning-lockout.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const wait = (ms) => new Promise((go) => setTimeout(go, ms));

(DB_URL ? describe : describe.skip)('LS #1394 attacks', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, S, N, said, server, person, coachOf, newChat, call, link, photo, ledger } = world;
  const service = () => server.app.get(ChatPhotosService);
  const answerOf = (work) =>
    work.then(
      (body) => ({ status: 201, body }),
      (err) => {
        if (!(err instanceof HttpException)) return { status: 500, body: { code: err.code ?? err.message } };
        return { status: err.getStatus(), body: err.getResponse() };
      },
    );
  const save = (who, photos, words = null, more = {}) => {
    const client_id = who.role === 'student' ? who.id : who.chat.split('/')[3];
    const write = (tx, made) =>
      tx.coachMessage.create({ data: { coach_id: H, client_id, sender_id: who.id, ...made, ...more } });
    return answerOf(service().save(who.id, photos, words, write));
  };
  const messages = (client_id) => db.coachMessage.findMany({ where: { client_id }, include: { card: true } });
  const cron = async () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map((s) => new s(supabase));
    const job = new VoiceErasureService(db, voice, images);
    // Two days on: every open row is due, uploads too.
    for (let day = 2; day < 6; day += 1) {
      let n = 1;
      while (n > 0) n = (await job.retryDue(new Date(LINK_DIES * 1000 + day * 86_400_000))).completed;
    }
  };

  it('L1 who gets a link: ended assignment, removed team member, deleted client, block of either kind, odd ids', async () => {
    const { id, client, coach, team } = await newChat();
    expect((await link(team)).status).toBe(201);
    await db.subCoachAssignment.updateMany({ where: { client_id: id }, data: { unassigned_at: new Date() } });
    expect((await link(team)).status).toBe(404);
    await db.subCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: S, client_id: id } });
    expect((await link(team)).status).toBe(201);
    // A block between the client and the head coach only: the rule of words is the pair that writes.
    await db.userBlock.create({ data: { blocker_id: id, blocked_id: S } });
    expect((await link(team)).status).toBe(403);
    expect((await link(coach)).status).toBe(201);
    expect((await link(client)).status).toBe(201);
    for (const odd of ['', '%2e%2e', `${id}%2f..%2f${id}`, id.toUpperCase(), 'null', randomUUID()]) {
      const a = await call(coach, 'POST', `/coach/clients/${odd}/messages/photos/upload-url`, { mime: 'image/jpeg', size_bytes: 5 });
      expect([odd, [400, 404].includes(a.status)]).toEqual([odd, true]);
    }
  });

  it('L2 the body of a link: only a JPEG of 1 byte to 10 MB, nothing beside it', async () => {
    const { client } = await newChat();
    const ask = (body) => call(client, 'POST', '/messages/photos/upload-url', body).then((a) => a.status);
    const mime = 'image/jpeg';
    expect([
      await ask({ mime, size_bytes: 10_485_760 }), await ask({ mime, size_bytes: 10_485_761 }), await ask({ mime, size_bytes: 0 }),
      await ask({ mime, size_bytes: 1.5 }), await ask({ mime }), await ask({ size_bytes: 5 }), await ask({}),
      await ask({ mime, size_bytes: 5, key: 'x' }), await ask({ mime, size_bytes: 5, client_id: N }),
    ]).toEqual([201, 400, 400, 400, 400, 400, 400, 400, 400]);
  });

  it('L3 no send route takes photos at this head, and nothing is saved', async () => {
    const chat = await newChat();
    const p = await photo(chat.client);
    for (const who of [chat.client, chat.coach]) {
      const a = await call(who, 'POST', who.chat, { photos: [p], client_message_id: randomUUID() });
      const b = await call(who, 'POST', who.chat, { body: 'x', photos: [p], client_message_id: randomUUID() });
      expect([a.status, b.status]).toEqual([400, 400]);
    }
    expect(await messages(chat.id)).toEqual([]);
  });

  it('L4 a locked client: exactly POST on this one path', () => {
    const open = (m, p) => isCoachThreadOperationWhileLocked(m, p);
    expect(open('POST', 'messages/photos/upload-url')).toBe(true);
    for (const [m, p] of [
      ['GET', 'messages/photos/upload-url'], ['DELETE', 'messages/photos/upload-url'], ['POST', 'messages/photos'],
      ['POST', 'messages/photos/upload-url/x'], ['POST', 'messages/voice-upload'], ['POST', 'coach/clients/a/messages/photos/upload-url'],
    ]) expect([m, p, open(m, p)]).toEqual([m, p, false]);
  });

  it('K1 one letter changed anywhere in the key, and keys of others, never touch a file', async () => {
    const { client, coach } = await newChat();
    const p = await photo(client);
    const at = p.key.indexOf('/') + 1;
    const flip = (c) => (c === '0' ? '1' : /[0-9a-f]/.test(c) ? '0' : c);
    const wrong = new Set();
    for (let i = 0; i < p.key.length; i += 1) {
      const k = p.key.slice(0, i) + flip(p.key[i]) + p.key.slice(i + 1);
      if (k !== p.key) wrong.add(k);
    }
    for (const k of [
      p.key.toUpperCase(), `${p.key}\n`, ` ${p.key}`, `/${p.key}`, `${p.key}?x=1`, p.key.replace('/', '//'), p.key.replace('/', '%2f'),
      p.key.replace('.jpg', '.sent.sent.jpg'), p.key.replace('.jpg', '.jpeg'), `${coach.id}/${p.key.slice(at)}`, `${client.id}/../${p.key}`, '',
    ]) wrong.add(k);
    storage.calls = [];
    for (const key of wrong) {
      files.set(key, JPEG);
      expect([key.length, await save(client, [{ ...p, key }])]).toEqual([key.length, bad('key_invalid')]);
      files.delete(key);
    }
    expect(wrong.size).toBeGreaterThan(100);
    expect(await save(coach, [p])).toEqual(bad('key_invalid'));
    expect(storage.calls).toEqual([]);
    expect((await save(client, [p])).status).toBe(201);
  });

  it('K2 storage fails at the second of three copies, and at the erasing too: the job takes the first copy later', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client), await photo(client)];
    storage.down = new RegExp(`^(copy ${photos[1].key}|remove)`);
    expect(await save(client, photos, 'words')).toEqual(NO_STORAGE);
    expect([await messages(id), copies(photos)]).toEqual([[], [true, false, false]]);
    const open = await ledger(both(photos));
    expect(open.map((r) => [r.target, r.completed_at])).toEqual([[sentImageKey(photos[0].key), null]]);
    storage.down = null;
    // The copy waits for the job: the same uploads under a new message key are refused, the others are free.
    expect(await save(client, photos, 'words', { client_message_id: randomUUID() })).toEqual(bad('key_used'));
    expect((await save(client, photos.slice(1), 'words', { client_message_id: randomUUID() })).status).toBe(201);
    await cron();
    expect(copies(photos)).toEqual([false, true, true]);
    expect(photos.map((p) => files.has(p.key))).toEqual([false, false, false]);
  });

  it('K3 the copy is made but its answer is lost (body, Found not fixed): what is left behind', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const real = bucket.copy;
    bucket.copy = async (from, to) => {
      const answer = await real(from, to);
      if (from !== photos[1].key) return answer;
      bucket.copy = real;
      return { data: null, error: Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' }) };
    };
    const answer = await save(client, photos);
    await cron();
    console.log(`K3 answer=${answer.status} ${answer.body.code} messages=${(await messages(id)).length} copies left=${copies(photos)}`);
    expect(await messages(id)).toEqual([]);
    expect(copies(photos)[0]).toBe(false);
  });

  it('K4 storage is silent at the first question: 503, nothing saved, and the same uploads go through on the next try', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    storage.down = /^info .*\.jpg$/;
    const a = await save(client, photos);
    expect([a, await messages(id)]).toEqual([NO_STORAGE, []]);
    storage.down = null;
    // A check that got no answer erases nothing, so the same uploads go through on the next try.
    expect((await save(client, photos)).status).toBe(201);
  });

  it('F1 sixty rounds of sends that share uploads, with random pauses and faults: a saved message has its files, a refused one leaves none', async () => {
    const names = ['info', 'copy', 'remove', 'createSignedUrl'];
    const real = Object.fromEntries(names.map((n) => [n, bucket[n]]));
    const tally = {};
    const wrong = [];
    try {
      for (let round = 0; round < 60; round += 1) {
        const { id, client } = await newChat();
        const [a, b, c] = [await photo(client), await photo(client), await photo(client)];
        const same = randomUUID();
        const sets = [[[a, b], [b, a]], [[a, b, c], [a, b, c]], [[a, b], [a, c]], [[a, b, c], [c]]][round % 4];
        const keys = round % 3 === 0 ? [same, same] : [randomUUID(), randomUUID()];
        for (const n of names) {
          bucket[n] = async (...args) => {
            await wait(Math.random() * 12);
            if (n === 'copy' && Math.random() < 0.18) return { data: null, error: Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' }) };
            const answer = await real[n](...args);
            await wait(Math.random() * 6);
            return answer;
          };
        }
        const sends = await Promise.all(sets.map(async (set, k) => {
          await wait(Math.random() * 15);
          return save(client, set, null, { client_message_id: keys[k] });
        }));
        Object.assign(bucket, real);
        await cron();
        for (const s of sends) {
          const name = `${s.status} ${s.body.code ?? 'saved'}`;
          tally[name] = (tally[name] ?? 0) + 1;
        }
        const saved = await messages(id);
        const living = saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
        const there = [a, b, c].map((p) => sentImageKey(p.key)).filter((k) => files.has(k));
        const lost = living.filter((k) => !files.has(k)).length;
        const left = there.filter((k) => !living.includes(k)).length;
        const twice = living.length - new Set(living).size;
        if (lost || left || twice || saved.length !== sends.filter((s) => s.status === 201).length) {
          wrong.push({ round, keys: keys[0] === keys[1] ? 'same' : 'two', saved: saved.length, answers: sends.map((s) => s.body.code ?? 'saved'), lost, left, twice });
        }
      }
    } finally {
      Object.assign(bucket, real);
    }
    console.log(`F1 answers ${JSON.stringify(tally)}`);
    console.log(`F1 wrong ${JSON.stringify(wrong)}`);
    expect(wrong).toEqual([]);
  }, 300_000);

  it('V1 a link of 15 minutes is made anew at each view, for the sent copy only', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    await save(client, photos, 'words');
    const rows = await messages(id);
    storage.calls = [];
    const one = (await service().views(rows)).get(rows[0].id);
    expect(one.photos).toEqual([{ url: linkTo(sentImageKey(photos[0].key), 900), width: 800, height: 600 }]);
    expect(Object.keys(one).sort()).toEqual(['expires_at', 'photos', 'words']);
    expect(storage.calls).toEqual([`sign-all ${sentImageKey(photos[0].key)}`]);
    // A row that claims another sender, or none, shows nothing.
    for (const sender_id of [H, N, null]) expect((await service().views([{ ...rows[0], sender_id }])).size).toBe(0);
  });

  it('Z the stored key is in no answer and no log line of all the above', () => {
    expect(said.filter((t) => /\.jpg/.test(t))).toEqual([]);
  });
});
