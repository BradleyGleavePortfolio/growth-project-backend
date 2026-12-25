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

  it('A1 the same send twice at the same moment, one key, 700 times', async () => {
    const seen = [];
    const wrong = [];
    for (let i = 0; i < 700; i += 1) {
      const { id, client } = await newChat();
      const photos = await many(client, 1);
      const key = randomUUID();
      storage.together = 2;
      const answers = await Promise.all([send(client, photos, key), send(client, photos, key)]);
      storage.together = 0;
      seen.push(answers.map(code).sort().join(' + '));
      const m = await db.coachMessage.count({ where: { client_id: id } });
      if (m !== 1 || !files.has(sentImageKey(photos[0].key))) wrong.push(m);
    }
    say('A1b', { seen: tally(seen), wrong });
    expect(wrong).toEqual([]);
  }, 280_000);
  it('A2 random tries, pauses, faults and deletes: one message at most, its photos stay, nothing is left', async () => {
    const [codes, wrong, silentSaves] = [[], [], []];
    const modes = ['before', 'after', 'throw', 'page'];
    const ends = [];
    let on = true;
    const begin = db.$transaction.bind(db);
    const stops = [];
    let stopping = 0;
    db.$transaction = async (run, options) => {
      if (options?.timeout !== 15_000 || Math.random() >= stopping) return begin(run, options);
      if (Math.random() < 0.5) {
        stops.push('stopped before the commit');
        return begin(async (tx) => (await run(tx), Promise.reject(new Error('stopped'))), options);
      }
      await begin(run, options);
      stops.push('answer of the commit lost');
      throw new Error('stopped');
    };
    const cron = (async () => {
      while (on) {
        await job().retryDue(new Date());
        await sleep(15);
      }
    })();
    for (let round = 0; round < 330; round += 1) {
      const chat = await newChat();
      const { id } = chat;
      const who = round % 3 === 2 ? chat.coach : chat.client;
      const n = 1 + Math.floor(Math.random() * 3);
      const base = await many(who, n);
      const key = randomUUID();
      const p = [0, 0.05, 0.15][round % 3 === 0 ? 1 : Math.floor(Math.random() * 3)];
      stopping = round % 2 ? 0.2 : 0;
      const slow = Math.random() * 14;
      wait = () => Math.random() * slow;
      fault = (op) => (op !== 'createSignedUploadUrl' && Math.random() < p ? modes[Math.floor(Math.random() * 4)] : null);
      const tries = 2 + Math.floor(Math.random() * 3);
      const answers = await Promise.all(
        Array.from({ length: tries }, async () => {
          await sleep(Math.random() * 60);
          const photos = Math.random() < 0.3 ? await many(who, n) : base;
          const a = await send(who, photos, key);
          if (a.status === 201 && Math.random() < 0.25) {
            const d = await call(who, 'DELETE', `${who.chat}/${a.body.id}`);
            codes.push(`delete ${d.status}`);
          }
          return a;
        }),
      );
      fault = () => null;
      stopping = 0;
      let last = answers.find((a) => a.status === 201);
      if (!last) {
        last = await send(who, await many(who, n), key);
        codes.push(`anew ${code(last)}`);
      }
      codes.push(...answers.map(code));
      const ids = new Set(answers.filter((a) => a.status === 201).map((a) => a.body.id));
      const before = await state([id], [id]);
      await clean();
      const s = await state([id], who === chat.client ? [id] : [H, id]);
      const told = await pushes(id);
      const all = await db.coachMessage.count({ where: { client_id: id } });
      if (told !== 1) silentSaves.push({ round, told, all });
      if (ids.size > 1 || all !== 1 || before.lost || s.lost || s.left) wrong.push({ round, ids: ids.size, all, before, s });
      ends.push(s.dead ? 'deleted' : 'kept');
    }
    on = false;
    await cron;
    db.$transaction = begin;
    say('A2 stops', tally(stops));
    say('A2', { codes: tally(codes), ends: tally(ends), wrong: wrong.length, first: wrong.slice(0, 5), silentSaves });
    expect(wrong).toEqual([]);
    expect(silentSaves).toEqual([]);
  }, 1_200_000);

});
