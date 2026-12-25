/** LO lens, second half, round 1: attacks on the send, the reads, edit and delete of chat photos. Throwaway. */
import {
  audit,
  both,
  bucket,
  chatPhotoWorld,
  copies,
  files,
  type Json,
  LINK_DIES,
  type Person,
  push,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import {
  CommunityImageStore,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { type ChatPhotoInput, photosOfCard } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Seen = { photos: Array<{ url: string | null }>; expires_at: string; words: boolean };
type Message = { id: string; body: string | null; deleted: boolean; card: { snapshot: Seen } | null };
const wait = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));
const silent = {
  data: null,
  error: Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' }),
};
const real = { ...bucket };
const calm = () => Object.assign(bucket, real);
type Faults = { slow: number; copyFails: number; copyLost: number; infoFails: number; removeFails: number };
const chaos = (o: Faults) => {
  const p = (x: number) => Math.random() < x;
  const pause = () => wait(Math.random() * o.slow);
  Object.assign(bucket, {
    createSignedUrl: async (key: string, life: number) => (
      await pause(), real.createSignedUrl(key, life)
    ),
    info: async (key: string) => (await pause(), p(o.infoFails) ? silent : real.info(key)),
    copy: async (from: string, to: string) => {
      await pause();
      if (p(o.copyFails)) return silent;
      const answer = await real.copy(from, to);
      await pause();
      return p(o.copyLost) ? silent : answer;
    },
    remove: async (keys: string[]) => (
      await pause(), p(o.removeFails) ? silent : real.remove(keys)
    ),
  });
};

(DB_URL ? describe : describe.skip)('LO attack on chat photo messages', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, S, N, said, newChat, call, photo, ledger, coachOf } = world;
  const send = (who: Person, photos: unknown, more: Json = {}, chat = who.chat) =>
    call(who, 'POST', chat, { photos, client_message_id: randomUUID(), ...more });
  const page = async (who: Person) =>
    cast<Message[]>((await call(who, 'GET', `${who.chat}?limit=100`)).body);
  const act = (who: Person, method: string, id: unknown, body?: object) =>
    call(who, method, `${who.chat}/${id}`, body);
  const job = () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    return new VoiceErasureService(cast(db), voice, cast(images));
  };
  const FAR = new Date((LINK_DIES + 172_800) * 1000);
  const allWork = async (at = FAR) => {
    while ((await job().retryDue(at)).completed > 0);
  };
  const many = async (who: Person, n: number) => {
    const photos: ChatPhotoInput[] = [];
    while (photos.length < n) photos.push(await photo(who));
    return photos;
  };
  const says = (a: { status: number; body: Json }) =>
    `${a.status} ${String(a.body.code ?? '').replace('messaging.photo.', '')}`.trim();
  const tally = (list: string[]) => {
    const t: Record<string, number> = {};
    for (const x of list) t[x] = (t[x] ?? 0) + 1;
    return t;
  };
  /** Photos of standing messages without a file, and sent copies or uploads without a message, over the whole world. */
  const books = async () => {
    const rows = await db.coachMessage.findMany({ include: { card: true } });
    const shown = rows.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    const open = await db.communityVoiceErasure.count({ where: { completed_at: null } });
    return {
      lost: shown.filter((k) => !files.has(k)).length,
      left: [...files.keys()].filter((k) => !shown.includes(k)).length,
      twice: shown.length - new Set(shown).size,
      open,
    };
  };
  const pushes = async (client: string) => {
    await wait(120);
    return push.mock.calls.filter(([, p]) => p.threadId === client).length;
  };
  afterEach(() => {
    calm();
  });

  it.each([
    ['read at the same moment', 2, 0, 0],
    ['called side by side', 0, 0, 0],
    ['side by side, storage takes up to 20 ms a call', 0, 20, 0],
    ['the second up to 60 ms later, storage up to 20 ms a call', 0, 20, 60],
  ])('L1 one send twice (%s): the second hears the first message', async (name, together, slow, late) => {
    const { id, client } = await newChat();
    const heard: string[] = [];
    let same = 0;
    if (slow) chaos({ slow, copyFails: 0, copyLost: 0, infoFails: 0, removeFails: 0 });
    for (let i = 0; i < 150; i += 1) {
      const photos = [await photo(client)];
      const more = { client_message_id: randomUUID() };
      storage.together = together;
      const second = async () => (await wait(Math.random() * late), send(client, photos, more));
      const answers = await Promise.all([send(client, photos, more), second()]);
      storage.together = 0;
      heard.push(answers.map(says).sort().join(' + '));
      if (answers.every((a) => a.status === 201)) same += Number(answers[0].body.id === answers[1].body.id);
      const kept = await db.coachMessage.count({ where: { client_message_id: more.client_message_id } });
      if (kept !== 1) heard.push(`MESSAGES ${kept}`);
    }
    calm();
    console.log(`L1 ${name}: ${JSON.stringify(tally(heard))} same ${same} pushes ${await pushes(id)}`);
    expect(tally(heard)).toEqual({ '201 + 201': 150 });
  });

  it('L2 the phone of the PLAN under random pauses and faults: once is once, nothing lost, nothing left', async () => {
    const seen: string[] = [];
    const wrong: string[] = [];
    const expected = new Map<string, number>();
    for (let round = 0; round < 160; round += 1) {
      const chat = await newChat();
      const who = [chat.client, chat.coach, chat.team][round % 3];
      const n = 1 + (round % 3);
      const first = await many(who, n);
      const mode = ['same', 'shared', 'anew', 'delete'][round % 4];
      chaos({ slow: 12, copyFails: 0.15, copyLost: 0.1, infoFails: 0.04, removeFails: 0.2 });
      /** Sends until it is saved; what names the photo or storage goes with new uploads, under the same key. */
      const phone = async (mine: ChatPhotoInput[], key: string, late: number) => {
        await wait(Math.random() * late);
        for (let t = 0; t < 12; t += 1) {
          const a = await send(who, mine, { client_message_id: key });
          seen.push(says(a));
          if (a.status === 201) return String(a.body.id);
          if (![422, 503].includes(a.status)) wrong.push(`round ${round} ${mode}: ${says(a)}`);
          mine = await many(who, n);
        }
        return 'never';
      };
      const [k1, k2] = [randomUUID(), randomUUID()];
      const other = mode === 'shared' ? [...first].reverse() : mode === 'anew' ? await many(who, n) : first;
      const keyOf = mode === 'shared' ? k2 : k1;
      const [a, b] = await Promise.all([phone(first, k1, 30), phone(other, keyOf, 30)]);
      if (a === 'never' || b === 'never') wrong.push(`round ${round}: never`);
      if ((a === b) !== (mode !== 'shared')) wrong.push(`round ${round} ${mode}: ${a} ${b}`);
      if (mode === 'delete') {
        const gone = await Promise.all([act(who, 'DELETE', a), act(who, 'DELETE', a), phone(first, k1, 5)]);
        for (const g of [gone[0], gone[1]]) if (g.status !== 200) wrong.push(`round ${round}: delete ${g.status}`);
        if (gone[2] !== a) wrong.push(`round ${round}: a deleted message came back`);
      }
      calm();
      expected.set(chat.id, mode === 'shared' ? 2 : 1);
      if (round % 5 === 0) await job().retryDue(new Date());
    }
    await wait(200);
    for (const [client_id, want] of expected) {
      const kept = await db.coachMessage.count({ where: { client_id } });
      const told = push.mock.calls.filter(([, p]) => p.threadId === client_id).length;
      const rows = audit.mock.calls
        .map(([r]) => r)
        .filter((r) => r.action === 'messaging.sent' && [r.actorId, r.targetUserId].includes(client_id));
      if (kept !== want || told !== want || rows.length !== want) {
        wrong.push(`${client_id.slice(0, 4)}: messages ${kept} pushes ${told} audit ${rows.length}, wanted ${want}`);
      }
    }
    await allWork();
    const end = await books();
    console.log(`L2 answers ${JSON.stringify(tally(seen))} books ${JSON.stringify(end)} wrong ${wrong.length} ${wrong.slice(0, 6).join(' ; ')}`);
    expect([wrong, end]).toEqual([[], { lost: 0, left: 0, twice: 0, open: 0 }]);
  }, 240_000);

  it('L3 the second try comes while the first still copies: what it hears, and what it costs', async () => {
    const { id, client } = await newChat();
    const photos = await many(client, 3);
    const more = { client_message_id: randomUUID() };
    let copying: () => void = () => undefined;
    const started = new Promise<void>((go) => (copying = go));
    Object.assign(bucket, {
      copy: async (from: string, to: string) => (copying(), await wait(400), real.copy(from, to)),
    });
    const first = send(client, photos, more);
    await started;
    const second = await send(client, photos, more);
    const anew = await send(client, await many(client, 3), more);
    const saved = await first;
    calm();
    console.log(`L3 second ${says(second)}; with new uploads ${says(anew)}; pushes ${await pushes(id)}`);
    expect([saved.status, anew.status, anew.body.id === saved.body.id, await pushes(id)]).toEqual([201, 201, true, 1]);
    expect(copies(photos)).toEqual([true, true, true]);
  });

  it('L4 the walk: twice on a weak signal, read an hour later, answered, one sent by mistake is deleted', async () => {
    const { id, client, coach, team } = await newChat();
    const asked = await many(client, 1);
    const more = { client_message_id: randomUUID(), body: 'This one?' };
    const lostAnswer = await send(client, asked, more);
    const again = await send(client, asked, more);
    expect([again.status, again.body.id]).toEqual([201, lostAnswer.body.id]);
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    for (const m of [10, 50, 61, 75]) await job().retryDue(at(m));
    const [one] = await page(coach);
    expect([one.body, one.card?.snapshot.words, one.card?.snapshot.photos.length]).toEqual(['This one?', true, 1]);
    expect(files.has(sentImageKey(asked[0].key))).toBe(true);
    const right = await many(coach, 1);
    const answer = await send(coach, right, { reply_to_id: one.id });
    const mistake = await many(coach, 2);
    const wrong = await send(coach, mistake, { body: 'Sorry, wrong chat' });
    expect((await act(coach, 'DELETE', wrong.body.id)).status).toBe(200);
    expect(both(mistake).filter((k) => files.has(k))).toEqual([]);
    for (const m of [75, 126, 180, 4320]) await allWork(at(m));
    const heads = (rows: Message[]) =>
      rows.map((m) => [m.id, m.body, m.deleted, m.card?.snapshot.photos.map((p) => typeof p.url) ?? null]);
    const wanted = [
      [wrong.body.id, null, true, null],
      [answer.body.id, 'Photo', false, ['string']],
      [one.id, 'This one?', false, ['string']],
    ];
    for (const who of [client, coach, team]) expect(heads(await page(who))).toEqual(wanted);
    const mine = both([...asked, ...right, ...mistake]).filter((k) => files.has(k));
    expect(mine).toEqual([sentImageKey(asked[0].key), sentImageKey(right[0].key)].sort());
    const late = await send(client, asked, more);
    expect([late.status, late.body.id]).toEqual([201, one.id]);
    const foreign = coachOf(N, id);
    expect((await call(foreign, 'GET', foreign.chat)).status).toBe(404);
    expect(await pushes(id)).toBe(3);
  });

  it.each([
    ['remove gets no answer', () => (storage.down = /^remove/)],
    ['the look gets no answer', () => (storage.down = /^info/)],
    ['neither answers', () => (storage.down = /^(remove|info)/)],
    ['only the second photo is refused', () => undefined],
    [
      'the storage client breaks',
      () => Object.assign(bucket, { remove: () => Promise.reject(new Error('socket')), info: () => Promise.reject(new Error('socket')) }),
    ],
  ])('L5 delete of three photos while %s: 200, gone for both, the files go by the job', async (name, fault) => {
    const { client, coach } = await newChat();
    const photos = await many(client, 3);
    const { id } = (await send(client, photos, { body: 'Three' })).body;
    if (name.startsWith('only')) storage.down = new RegExp(`^remove ${sentImageKey(photos[1].key)}`);
    else fault();
    const answer = await act(client, 'DELETE', id);
    storage.down = null;
    calm();
    expect([answer.status, answer.body.deleted, answer.body.body]).toEqual([200, true, null]);
    for (const who of [client, coach]) {
      const [m] = await page(who);
      expect([m.body, m.deleted, m.card]).toEqual([null, true, null]);
    }
    await allWork();
    expect(both(photos).filter((k) => files.has(k))).toEqual([]);
    const rows = await ledger(both(photos));
    expect(rows.map((r) => [r.reason, !!r.completed_at, r.last_error])).toEqual(rows.map(() => ['author_delete', true, null]));
  });

  it('L6 two deletes, the job and a replay at the same moment: gone for good, one deletion is written down', async () => {
    const wrong: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const { client } = await newChat();
      const photos = await many(client, 2);
      const more = { client_message_id: randomUUID() };
      const { id } = (await send(client, photos, more)).body;
      chaos({ slow: 6, copyFails: 0, copyLost: 0, infoFails: 0.1, removeFails: 0.2 });
      const [a, b, c] = await Promise.all([
        act(client, 'DELETE', id),
        act(client, 'DELETE', id),
        send(client, photos, more),
        wait(Math.random() * 10).then(() => job().retryDue(FAR)),
      ]);
      calm();
      await allWork();
      const left = both(photos).filter((k) => files.has(k)).length;
      const rows = audit.mock.calls.filter(([r]) => r.targetId === id && r.action === 'messaging.deleted').length;
      const line = [a.status, b.status, c.status, c.body.id === id, left, rows].join(' ');
      if (line !== '200 200 201 true 0 1') wrong.push(line);
    }
    console.log(`L6 wrong ${JSON.stringify(tally(wrong))}`);
    expect(wrong).toEqual([]);
  }, 120_000);

  it('L7 the same three uploads in two orders under two keys at the same moment', async () => {
    const { client } = await newChat();
    const heard: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      const photos = await many(client, 3);
      storage.together = 0;
      const answers = await Promise.all([send(client, photos), send(client, [...photos].reverse())]);
      heard.push(answers.map(says).sort().join(' + '));
    }
    console.log(`L7 ${JSON.stringify(tally(heard))}`);
    expect(tally(heard)).toEqual({ '201 + 422 key_used': 80 });
  });

  it('L8 after a block a person still takes the own photo back, and the other one sees nothing', async () => {
    const { id, client, coach } = await newChat();
    const photos = await many(client, 1);
    const sent = await send(client, photos);
    await db.userBlock.create({ data: { blocker_id: H, blocked_id: id } });
    expect([await page(client), await page(coach)]).toEqual([[], []]);
    expect((await act(client, 'DELETE', sent.body.id)).status).toBe(200);
    expect(both(photos).filter((k) => files.has(k))).toEqual([]);
    await db.userBlock.deleteMany({ where: { blocked_id: id } });
    expect((await page(coach)).map((m) => [m.deleted, m.card])).toEqual([[true, null]]);
  });

  it('L9 storage signs nothing: sent all the same, the place of each photo is kept', async () => {
    const { client, coach } = await newChat();
    storage.down = /^sign-all/;
    const sent = await send(client, await many(client, 2));
    const rows = [cast<Message>(sent.body), ...(await page(client)), ...(await page(coach))];
    expect(sent.status).toBe(201);
    for (const m of rows) {
      expect(m.card?.snapshot.photos).toEqual([
        { url: null, width: 800, height: 600 },
        { url: null, width: 800, height: 600 },
      ]);
    }
    storage.down = null;
    expect((await page(coach))[0].card?.snapshot.photos.map((p) => typeof p.url)).toEqual(['string', 'string']);
  });

  it('L10 the look at the card fails after the save: the next try answers the message, nobody is told twice', async () => {
    const { id, client } = await newChat();
    const photos = await many(client, 1);
    const more = { client_message_id: randomUUID() };
    jest
      .spyOn(db.coachMessageCard, 'findUnique')
      .mockImplementationOnce(() => cast<never>(Promise.reject(new Error('database away'))));
    const first = await send(client, photos, more);
    const second = await send(client, photos, more);
    console.log(`L10 first ${says(first)} second ${says(second)}`);
    expect([second.status, await db.coachMessage.count({ where: { client_id: id } }), await pushes(id)]).toEqual([201, 1, 1]);
  });

  it('L11 the quoted message is gone: refused before the photos, which then go without the quote', async () => {
    const { client, coach } = await newChat();
    const asked = await call(coach, 'POST', coach.chat, { body: 'Show me' });
    await act(coach, 'DELETE', asked.body.id);
    const photos = await many(client, 2);
    const more = { client_message_id: randomUUID() };
    storage.calls = [];
    const no = await send(client, photos, { ...more, reply_to_id: asked.body.id });
    expect([says(no), storage.calls]).toEqual(['409 messaging.reply_target_unavailable', []]);
    expect((await send(client, photos, more)).status).toBe(201);
  });

  it('L12 a coach sends an upload of one chat into another: once, and it goes with that message', async () => {
    const [a, b] = [await newChat(), await newChat()];
    const photos = await many(a.coach, 1);
    const inB = await send(b.coach, photos);
    expect([inB.status, says(await send(a.coach, photos))]).toEqual([201, '422 key_used']);
    expect([(await page(a.client)).length, (await page(b.client)).length]).toEqual([0, 1]);
    expect((await act(a.coach, 'DELETE', inB.body.id)).status).toBe(404);
    expect((await act(b.coach, 'DELETE', inB.body.id)).status).toBe(200);
    expect(both(photos).filter((k) => files.has(k))).toEqual([]);
  });

  it('L13 a team member who left the client: the photo stays for the two, not for the one who left', async () => {
    const { id, client, coach, team } = await newChat();
    const sent = await send(team, await many(team, 1), { body: 'Like this' });
    expect((await act(coach, 'DELETE', sent.body.id)).status).toBe(403);
    await db.subCoachAssignment.deleteMany({ where: { client_id: id, sub_coach_id: S } });
    for (const who of [client, coach]) {
      expect((await page(who))[0].card?.snapshot.photos.map((p) => typeof p.url)).toEqual(['string']);
    }
    expect((await call(team, 'GET', team.chat)).status).toBe(404);
  });

  it('L14 words go as before: no card in the answer, photos null is no photo, storage is not asked', async () => {
    const { client, coach } = await newChat();
    storage.calls = [];
    for (const who of [client, coach]) {
      const plain = await call(who, 'POST', who.chat, { body: 'Hi' });
      const none = await call(who, 'POST', who.chat, { body: 'Hi', photos: null });
      expect([plain.status, 'card' in plain.body, none.status, 'card' in none.body]).toEqual([201, false, 201, false]);
      expect((await call(who, 'POST', who.chat, { photos: null })).status).toBe(400);
      expect((await call(who, 'POST', who.chat, { body: '', photos: [] })).status).toBe(400);
    }
    expect(storage.calls).toEqual([]);
  });

  it('L15 storage answers 200 with nothing, or with a page of words: what a person hears', async () => {
    const { client } = await newChat();
    const heard: string[] = [];
    for (const text of ['', '<html>busy</html>']) {
      const photos = await many(client, 1);
      const mock = cast<jest.Mock>(global.fetch);
      const was = cast<typeof fetch>(mock.getMockImplementation());
      mock.mockImplementation(async (input: string, init: object) =>
        String(input).startsWith('https://s.test/') ? new Response(text, { status: 200 }) : was(input, init),
      );
      const a = await send(client, photos).finally(() => mock.mockImplementation(was));
      heard.push(`${says(a)}, file ${files.has(photos[0].key) ? 'kept' : 'erased'}`);
    }
    console.log(`L15 ${heard.join(' | ')}`);
  });

  it('L16 no answer, line, push or audit row of all this holds a key; the books are straight', async () => {
    const links = /"url":"https:\/\/s\.test\/sign\/[^"]+"/g;
    const texts = [...said, JSON.stringify(audit.mock.calls), JSON.stringify(push.mock.calls)];
    expect(texts.map((t) => t.replace(links, '')).filter((t) => t.includes('.jpg')).slice(0, 2)).toEqual([]);
    await allWork();
    expect(await books()).toEqual({ lost: 0, left: 0, twice: 0, open: 0 });
  });
});
