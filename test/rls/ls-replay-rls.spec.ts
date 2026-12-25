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
    const all = await db.coachMessage.findMany({ where: { OR: [{ client_id: { in: clients } }, { sender_id: { in: owners } }] }, include: { card: true } });
    const saved = all.filter((m) => clients.includes(m.client_id));
    const shown = all.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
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
