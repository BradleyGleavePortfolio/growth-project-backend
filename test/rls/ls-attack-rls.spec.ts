// @ts-nocheck
/** LS lens round 1 of #1419: attacks. Never merged. */
import {
  audit, bucket, chatPhotoWorld, files, JPEG, LINK_DIES, ping, push, storage, supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { CommunityImageStore, sentImageKey } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { photosOfCard } from '../../src/messaging/chat-photos';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const sleep = (ms) => new Promise((go) => setTimeout(go, ms));
const say = (name, what) => process.stdout.write(`LSOBS ${name} ${JSON.stringify(what)}\n`);
const tally = (list) => list.reduce((t, x) => ((t[x] = (t[x] ?? 0) + 1), t), {});
const silent = () => Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' });
const page5 = () => Object.assign(new Error('Slow down'), { name: 'StorageApiError', status: 503, statusCode: '503' });

describe('LS attacks', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, N, said, person, coachOf, newChat, call, photo, ledger } = world;
  const real = { ...bucket };
  /** What happens to one call of storage: null, before, after, throw, page; and how long it waits. */
  let fault = (_op, _key) => null;
  let wait = () => 0;
  let inner;
  beforeAll(() => {
    for (const op of ['info', 'copy', 'remove', 'createSignedUrl', 'createSignedUrls']) {
      bucket[op] = async (...args) => {
        const mode = fault(op, String(args[0]));
        await sleep(wait());
        if (mode === 'before') return { data: null, error: silent() };
        if (mode === 'page') return { data: null, error: page5() };
        if (mode === 'throw') throw new Error('socket hang up');
        const answer = await real[op](...args);
        await sleep(wait());
        if (mode === 'after') return { data: null, error: silent() };
        return answer;
      };
    }
    inner = global.fetch;
    global.fetch = async (input, init) => {
      if (!String(input).startsWith('https://s.test/')) return inner(input, init);
      const mode = fault('read', String(input));
      await sleep(wait());
      if (mode === 'before' || mode === 'throw') throw new Error('socket hang up');
      if (mode === 'page') return new Response('{"statusCode":"429"}', { status: 429 });
      if (mode === 'after') return new Response(Uint8Array.from(JPEG.bytes.slice(0, 20)), { status: 206 });
      return inner(input, init);
    };
  });
  afterAll(() => {
    Object.assign(bucket, real);
    global.fetch = inner;
  });
  beforeEach(() => {
    fault = () => null;
    wait = () => 0;
  });

  const send = (who, photos, client_message_id = randomUUID(), more = {}, chat = who.chat) =>
    call(who, 'POST', chat, { photos, client_message_id, ...more });
  const many = async (who, n) => {
    const out = [];
    while (out.length < n) out.push(await photo(who));
    return out;
  };
  const job = () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map((s) => new s(supabase));
    return new VoiceErasureService(db, voice, images);
  };
  const later = new Date((LINK_DIES + 172_800) * 1000);
  /** Messages of these chats, photos of theirs without a file, files of these people without a message. */
  const state = async (clients, owners) => {
    const saved = await db.coachMessage.findMany({ where: { client_id: { in: clients } }, include: { card: true } });
    const shown = saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    const mine = [...files.keys()].filter((k) => owners.some((o) => k.startsWith(o)));
    return {
      messages: saved.filter((m) => !m.deleted_at).length,
      dead: saved.filter((m) => m.deleted_at).length,
      lost: shown.filter((k) => !files.has(k)).length,
      left: mine.filter((k) => !shown.includes(k)).length,
      uploads: mine.filter((k) => !shown.includes(k) && !k.endsWith('.sent.jpg')).length,
    };
  };
  const clean = async () => {
    while ((await job().retryDue(later)).completed > 0);
  };
  const pushes = async (client) => {
    await sleep(60);
    return push.mock.calls.filter(([, p]) => p.threadId === client).length;
  };
  const code = (a) => (a.status === 201 ? '201' : `${a.status} ${String(a.body.code ?? a.body.error ?? '')}`);

  it('A1 the same send twice at the same moment, one key: what the second hears', async () => {
    const seen = [];
    const wrong = [];
    for (let i = 0; i < 150; i += 1) {
      const { id, client } = await newChat();
      const photos = await many(client, 1);
      const key = randomUUID();
      storage.together = 2;
      const answers = await Promise.all([send(client, photos, key), send(client, photos, key)]);
      storage.together = 0;
      seen.push(answers.map(code).sort().join(' + '));
      const s = await state([id], [id]);
      if (s.messages !== 1 || s.lost) wrong.push(s);
    }
    say('A1', { seen: tally(seen), wrong });
    expect(wrong).toEqual([]);
  }, 280_000);

  it('A2 random tries, pauses, faults and deletes: one message at most, its photos stay, nothing is left', async () => {
    const [codes, wrong, silentSaves] = [[], [], []];
    const modes = ['before', 'after', 'throw', 'page'];
    const ends = [];
    let on = true;
    const cron = (async () => {
      while (on) {
        await job().retryDue(new Date());
        await sleep(15);
      }
    })();
    for (let round = 0; round < 260; round += 1) {
      const chat = await newChat();
      const { id } = chat;
      const who = round % 3 === 2 ? chat.coach : chat.client;
      const n = 1 + Math.floor(Math.random() * 3);
      const base = await many(who, n);
      const key = randomUUID();
      const p = [0, 0.05, 0.15][round % 3 === 0 ? 1 : Math.floor(Math.random() * 3)];
      const slow = Math.random() * 14;
      wait = () => Math.random() * slow;
      fault = (op) => (op !== 'createSignedUploadUrl' && Math.random() < p ? modes[Math.floor(Math.random() * 4)] : null);
      const tries = 2 + Math.floor(Math.random() * 3);
      const answers = await Promise.all(
        Array.from({ length: tries }, async () => {
          await sleep(Math.random() * 60);
          const photos = Math.random() < 0.3 ? await many(who, n) : Math.random() < 0.2 ? [...base].reverse() : base;
          const a = await send(who, photos, key);
          if (a.status === 201 && Math.random() < 0.25) {
            const d = await call(who, 'DELETE', `${who.chat}/${a.body.id}`);
            codes.push(`delete ${d.status}`);
          }
          return a;
        }),
      );
      fault = () => null;
      let last = answers.find((a) => a.status === 201);
      if (!last) {
        last = await send(who, await many(who, n), key);
        codes.push(`anew ${code(last)}`);
      }
      codes.push(...answers.map(code));
      const ids = new Set(answers.filter((a) => a.status === 201).map((a) => a.body.id));
      const before = await state([id], [id]);
      await clean();
      const s = await state([id], who === chat.client ? [id] : [`${H}`]);
      const told = await pushes(id);
      const all = await db.coachMessage.count({ where: { client_id: id } });
      if (told !== 1) silentSaves.push({ round, told, all });
      if (ids.size > 1 || all !== 1 || before.lost || s.lost || s.left) wrong.push({ round, ids: ids.size, all, before, s });
      ends.push(s.dead ? 'deleted' : 'kept');
    }
    on = false;
    await cron;
    say('A2', { codes: tally(codes), ends: tally(ends), wrong, silentSaves });
    expect(wrong).toEqual([]);
    expect(Object.keys(tally(codes)).filter((c) => c.includes('500'))).toEqual([]);
    expect(silentSaves).toEqual([]);
  }, 580_000);

  it('A3 each call of storage fails in turn, in each way: send, again, anew, read, delete', async () => {
    const table = [];
    const wrong = [];
    const trace = [];
    fault = (op) => (trace.push(op), null);
    const first = await newChat();
    await send(first.client, await many(first.client, 2));
    const calls = trace.slice(-11);
    say('A3 calls', trace);
    for (let k = 0; k < calls.length; k += 1) {
      for (const mode of ['before', 'after', 'throw', 'page']) {
        const { id, client, coach } = await newChat();
        const photos = await many(client, 2);
        const key = randomUUID();
        let i = 0;
        fault = () => (i++ === k ? mode : null);
        const a = await send(client, photos, key);
        fault = () => null;
        const kept = photos.every((x) => files.has(x.key));
        const b = await send(client, photos, key);
        const c = await send(client, await many(client, 2), key);
        const [m, ...more] = (await call(coach, 'GET', coach.chat)).body;
        const urls = m.card.snapshot.photos.map((x) => !!x.url && files.has(x.url.split('/sign/')[1].split('?')[0]));
        await clean();
        const s = await state([id], [id]);
        const told = await pushes(id);
        table.push(`${k} ${calls[k]} ${mode}: ${code(a)} | again ${code(b)} | anew ${code(c)}${kept ? '' : ' | upload erased'}`);
        if (c.status !== 201 || more.length || urls.includes(false) || s.messages !== 1 || s.lost || s.left || told !== 1)
          wrong.push({ k, mode, urls, s, told, more: more.length });
        // The delete: its j-th call fails.
        let j = 0;
        fault = () => (j++ === k % 9 ? mode : null);
        const d = await call(client, 'DELETE', `/messages/${c.body.id}`);
        fault = () => null;
        await clean();
        const e = await state([id], [id]);
        if (d.status !== 200 || e.left || e.messages) wrong.push({ k, mode, d: d.status, e });
      }
    }
    say('A3', { table, wrong });
    expect(wrong).toEqual([]);
  }, 280_000);

  it('A4 a block, and a change of coach, while the photos are being copied', async () => {
    const out = {};
    for (const what of ['client blocks', 'coach blocks', 'client moves']) {
      for (const by of ['client', 'coach']) {
        const chat = await newChat();
        const { id } = chat;
        const photos = await many(chat[by], 1);
        const run = () =>
          what === 'client moves'
            ? db.user.update({ where: { id }, data: { coach_id: N } })
            : db.userBlock.create({
                data: what === 'client blocks' ? { blocker_id: id, blocked_id: H } : { blocker_id: H, blocked_id: id },
              });
        storage.meanwhile = { at: /^read/, run };
        const a = await send(chat[by], photos);
        const pages = [];
        for (const r of [chat.client, chat.coach]) {
          const g = await call(r, 'GET', r.chat);
          pages.push(Array.isArray(g.body) ? g.body.length : g.status);
        }
        out[`${what}, ${by} sends`] = [code(a), 'saved', (await state([id], [id])).messages, 'push', await pushes(id), 'pages', pages];
      }
    }
    say('A4', out);
  }, 60_000);

  it('A5 words the database refuses, and lines of the log', async () => {
    const { id, client } = await newChat();
    const from = said.length;
    const words = await call(client, 'POST', '/messages', { body: 'a\u0000b' });
    const photos = await many(client, 2);
    const a = await send(client, photos, randomUUID(), { body: 'a\u0000b' });
    const heard = said.slice(from).filter((t) => t.includes('.jpg') || t.includes(photos[0].key.slice(-30)));
    await clean();
    say('A5', { words: code(words), photos: code(a), heard, state: await state([id], [id]) });
    expect(heard).toEqual([]);
  });

  it('A6 two sends of the same uploads in another order at the same moment: no 500', async () => {
    const seen = [];
    const wrong = [];
    for (let i = 0; i < 120; i += 1) {
      const { id, client } = await newChat();
      const [a, b] = await many(client, 2);
      storage.together = 2;
      const key = randomUUID();
      const answers = await Promise.all([send(client, [a, b], key), send(client, [b, a], i % 2 ? key : randomUUID())]);
      storage.together = 0;
      seen.push(`${i % 2 ? 'one key' : 'two keys'}: ${answers.map(code).sort().join(' + ')}`);
      const s = await state([id], [id]);
      if (s.messages !== 1 || s.lost) wrong.push(s);
    }
    say('A6', { seen: tally(seen), wrong });
    expect(wrong).toEqual([]);
  }, 200_000);

  it('A7 a copy that takes longer than the transaction may last, for real, and a second try beside it', async () => {
    const { id, client } = await newChat();
    const photos = await many(client, 2);
    const key = randomUUID();
    let n = 0;
    fault = () => null;
    wait = () => 0;
    const copy = bucket.copy;
    bucket.copy = async (...args) => {
      if (n++ === 0) await sleep(17_000);
      return copy(...args);
    };
    const t = Date.now();
    const one = send(client, photos, key).then((a) => [code(a), Math.round((Date.now() - t) / 1000)]);
    await sleep(300);
    const fresh = await many(client, 2);
    const two = send(client, fresh, key).then((a) => [code(a), Math.round((Date.now() - t) / 1000)]);
    const words = call(client, 'POST', '/messages', { body: 'Beside it' }).then((a) => [code(a), Date.now() - t]);
    const answers = await Promise.all([one, two, words]);
    bucket.copy = copy;
    const third = await send(client, await many(client, 2), key);
    await clean();
    const s = await state([id], [id]);
    say('A7', { answers, third: code(third), s, told: await pushes(id) });
    expect([s.messages, s.lost, s.left]).toEqual([2, 0, 0]);
  }, 60_000);

  it('A8 replays: after a delete, after an edit, words for photos and photos for words, one key in two chats', async () => {
    const out = {};
    const { client, coach, id } = await newChat();
    const shape = (a) => [code(a), a.body.body, a.body.card === undefined ? 'no card key' : a.body.card === null ? 'null' : a.body.card.snapshot];
    const k1 = randomUUID();
    const p1 = await many(client, 1);
    const m1 = await send(client, p1, k1, { body: 'One' });
    await call(client, 'PATCH', `/messages/${m1.body.id}`, { body: 'Two' });
    out.afterEdit = shape(await send(client, p1, k1, { body: 'One' }));
    out.wordsForPhotos = shape(await call(client, 'POST', '/messages', { body: 'One', client_message_id: k1 }));
    await call(client, 'DELETE', `/messages/${m1.body.id}`);
    out.afterDelete = shape(await send(client, p1, k1, { body: 'One' }));
    out.afterDeleteAnew = shape(await send(client, await many(client, 1), k1, { body: 'One' }));
    out.usedUnderNewKey = shape(await send(client, p1, randomUUID()));
    const k2 = randomUUID();
    await call(client, 'POST', '/messages', { body: 'Words', client_message_id: k2 });
    out.photosForWords = shape(await send(client, await many(client, 1), k2));
    const other = await newChat();
    const k3 = randomUUID();
    const both = await Promise.all([
      send(coach, await many(coach, 1), k3),
      send(other.coach, await many(coach, 1), k3),
    ]);
    out.twoChats = both.map(code);
    const [shared] = await many(coach, 1);
    out.onePhotoTwoChats = (await Promise.all([send(coach, [shared]), send(other.coach, [shared])])).map(code);
    await clean();
    out.state = await state([id, other.id], [id, H, other.id]);
    say('A8', out);
    expect([out.state.lost, out.state.left]).toEqual([0, 0]);
  }, 60_000);

  it('A9 switches off, a key in the header alone, a share called photo, a card of the coach', async () => {
    const out = {};
    const { client, coach, id } = await newChat();
    process.env.FEATURE_MESSAGING_CORE_V2 = 'false';
    const a = await send(client, await many(client, 2));
    out.v2off = [code(a), JSON.stringify((await call(coach, 'GET', coach.chat)).body[0].card.snapshot).includes('"key"')];
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    const res = await fetch(`${world.server.url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-person': id, 'x-role': 'student', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ photos: await many(client, 1) }),
    });
    out.header = [res.status, (await res.json()).body];
    const [p] = await many(client, 1);
    out.sharePhoto = code(await call(client, 'POST', '/messages', { client_message_id: randomUUID(), card: { type: 'photo', photos: [p] } }));
    out.coachCard = code(await call(coach, 'POST', coach.chat, { photos: await many(coach, 1), client_message_id: randomUUID(), card: { type: 'share' } }));
    out.nullPhotos = [code(await call(client, 'POST', '/messages', { body: 'Hi', photos: null })), code(await call(client, 'POST', '/messages', { photos: null }))];
    const twice = await many(client, 1);
    const m = await send(client, twice);
    const dels = await Promise.all([1, 2, 3].map(() => call(client, 'DELETE', `/messages/${m.body.id}`)));
    out.threeDeletes = dels.map((d) => d.status);
    out.auditOfDeletes = audit.mock.calls.filter(([r]) => r.targetId === m.body.id && r.action === 'messaging.deleted').length;
    out.ledger = (await ledger([twice[0].key, sentImageKey(twice[0].key)])).map((r) => [!!r.completed_at, r.last_error, r.reason]);
    out.anyKey = said.filter((t) => t.replace(/"url":"[^"]+"/g, '').includes('.jpg')).length;
    say('A9', out);
    expect([out.v2off[1], out.anyKey]).toEqual([false, 0]);
  }, 60_000);
});
