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

  it('A4 a block, and a change of coach, while the photos are being copied', async () => {
    const out = {};
    for (const at of [/^read/, /^copy/])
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
        storage.meanwhile = { at, run };
        const a = await send(chat[by], photos);
        const pages = [];
        for (const r of [chat.client, chat.coach]) {
          const g = await call(r, 'GET', r.chat);
          pages.push(Array.isArray(g.body) ? g.body.length : g.status);
        }
        out[`${at.source.slice(1)}: ${what}, ${by} sends`] = [code(a), 'saved', (await state([id], [id])).messages, 'push', await pushes(id), 'pages', pages];
      }
    }
    say('A4', out);
  }, 60_000);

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

});
