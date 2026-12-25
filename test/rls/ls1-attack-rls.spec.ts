// @ts-nocheck
/** Review runs for the chat photos (throwaway, never merged). */
import {
  both, bucket, chatPhotoWorld, copies, files, LINK_DIES, pause, ping, push, storage, supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import { COMMUNITY_IMAGES_BUCKET, CommunityImageStore, sentImageKey } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const list = async (folder, { limit, offset }) => {
  const names = [...files.keys()].filter((key) => key.startsWith(`${folder}/`));
  const page = names.slice(offset, offset + limit);
  return { data: page.map((key) => ({ name: key.slice(folder.length + 1) })), error: null };
};
const nothing = { list: async () => ({ data: [], error: null }) };
const supabaseClient = {
  auth: { admin: { deleteUser: async () => ({ error: null }) } },
  storage: {
    ...supabase.getClient().storage,
    from: (name) => (name === COMMUNITY_IMAGES_BUCKET ? { ...bucket, list } : nothing),
  },
};
const stored = cast({ getClient: () => supabaseClient });
const rand = (n) => Math.floor(Math.random() * n);
const pick = (all) => all[rand(all.length)];
const count = (into, key) => (into[key] = (into[key] ?? 0) + 1);
const show = (name, what) => process.stdout.write(`\nLSR ${name}: ${JSON.stringify(what)}\n`);

(DB_URL ? describe : describe.skip)('LS1 attacks', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, H, N, said, person, coachOf, newChat, call, photo } = world;
  const send = (who, photos, client_message_id = randomUUID(), more = {}) =>
    call(who, 'POST', who.chat, { photos, client_message_id, ...more });
  const says = ({ status, body }) => `${status} ${body.code ?? body.error ?? 'sent'}`;
  const eraser = () => new VoiceErasureService(cast(db), new VoiceUploadProvider(stored), new CommunityImageStore(stored));
  const job = async (at = (LINK_DIES + 172_800) * 1000) => {
    while ((await eraser().retryDue(new Date(at))).completed > 0);
  };
  const team = async () => {
    const coach = await person('coach', null);
    const member = await person('coach', coach);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: member } });
    const client = await person('student', coach);
    await db.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: member, client_id: client } });
    return { coach, member, client };
  };
  const quiet = async () => ({ canceled: 0, alreadyInactive: 0 });
  const erase = async (userId, stripe = quiet) => {
    const config = cast({ get: () => undefined });
    const deletion = new AccountDeletionService(
      cast(db), cast({ write: async () => undefined }), config, stored, cast({}),
      new AccountDeletionStorageService(config, stored, cast({})),
      cast({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: stripe }),
      cast({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    );
    return (await deletion.finalizeUserDeletion(userId, { mode: 'admin' })).outcome;
  };
  const held = async (n = 1) => {
    for (let seen = 0; seen < n; await pause(15)) {
      [{ n: seen }] = await db.$queryRaw`SELECT count(*)::int AS "n" FROM pg_stat_activity
        WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
    }
  };
  /** Photos of saved messages without a file, files no saved message holds, cards that name a file twice. */
  const books = async (clients) => {
    const cards = await db.coachMessageCard.findMany({ where: { message: { client_id: { in: clients } } }, include: { message: true } });
    const named = cards.flatMap((c) => c.snapshot.photos.map((p) => p.key));
    return { cards: cards.length, lost: named.filter((k) => !files.has(k)).length, named };
  };
  const faults = (from) => said.slice(from).filter((s) => /Unhandled error|Internal server error/.test(s)).map((s) => s.replace(/[0-9a-f-]{36}/g, 'ID').slice(0, 260));

  it('A: 300 random rounds', async () => {
    const [heard, wrong, chats, folders] = [{}, [], [], []];
    const start = said.length;
    for (let r = 0; r < 300; r += 1) {
      const chat = await newChat();
      chats.push(chat.id);
      const by = pick(['client', 'coach', 'team']);
      const who = chat[by];
      folders.push(chat.id);
      const [photos, anew, key] = [[], [], randomUUID()];
      for (let n = 1 + rand(3); photos.length < n; ) photos.push(await photo(who));
      anew.push(await photo(who));
      const odds = pick([0, 0, 0.05, 0.15]);
      storage.slow = pick([0, 4, 12]);
      storage.down = odds ? { test: (c) => /^(copy|read|info|sign|remove)/.test(c) && Math.random() < odds } : null;
      const stop = pick(['none', 'none', 'before', 'after']);
      const real = db.$transaction.bind(db);
      let spy;
      if (stop !== 'none') {
        const closed = Object.assign(new Error('connection closed'), { code: 'P2028' });
        spy = jest.spyOn(db, '$transaction').mockImplementationOnce(async (run, options) => {
          if (typeof run !== 'function') return real(run, options);
          if (stop === 'after') await real(run, options);
          else await real(async (tx) => run(tx).then(() => Promise.reject(closed)), options);
          throw closed;
        });
      }
      const late = pick([0, 10, 60, 250]);
      const ways = [photos, photos];
      if (rand(2)) ways.push(photos);
      if (rand(3) === 0) ways.push(anew);
      const jobs = ways.map((p, i) => pause(i ? Math.random() * late : 0).then(() => send(who, p, key)));
      const foreign = rand(3) ? null : pause(Math.random() * late).then(() => send(who, [...photos].reverse()));
      const deleting = rand(4) ? null : Promise.race(jobs).then(async (a) => a.status === 201
        ? call(who, 'DELETE', `${who.chat}/${a.body.id}`) : null);
      const ends = rand(6) ? null : pause(Math.random() * 40).then(() => pick([
        () => db.userBlock.create({ data: { blocker_id: chat.id, blocked_id: who.id === chat.id ? H : who.id } }),
        () => db.user.update({ where: { id: chat.id }, data: { coach_id: N } }),
      ])());
      const cron = rand(3) ? null : pause(Math.random() * 60).then(() => eraser().retryDue(new Date(Date.now() + 3_000_000)));
      const answers = await Promise.all(jobs);
      const other = await foreign;
      const gone = await deleting;
      await Promise.all([ends, cron]);
      if (spy) spy.mockRestore();
      Object.assign(storage, { slow: 0, down: null });
      for (const a of answers) count(heard, says(a));
      if (other) count(heard, `other key ${says(other)}`);
      if (gone) count(heard, `delete ${gone.status}`);
      const last = await send(who, [ends ? anew[0] : await photo(who)], key);
      count(heard, `last ${says(last)}${ends ? ' (block or move)' : ''}`);
      if (!ends && last.status !== 201) wrong.push(['last', r, says(last), stop, by]);
      const ids = new Set([...answers, last].filter((a) => a.status === 201).map((a) => a.body.id));
      if (ids.size > 1) wrong.push(['two ids', r, by, stop]);
      const rows = await db.coachMessage.count({ where: { sender_id: who.id, client_message_id: key } });
      if (rows > 1) wrong.push(['two rows', r]);
      if ([...answers, last, ...(other ? [other] : []), ...(gone ? [gone] : [])].some((a) => a.status === 500)) wrong.push(['500', r, stop, by, !!gone, late]);
    }
    await pause(300);
    const told = {};
    for (const id of chats) {
      const rows = await db.coachMessage.count({ where: { client_id: id } });
      const pushes = push.mock.calls.filter(([, p]) => p.threadId === id).length;
      const pings = ping.mock.calls.filter(([c, e]) => c.clientId === id && e === 'new-message').length;
      count(told, `messages ${rows} pushes ${pushes} pings ${pings}`);
    }
    await job();
    const { cards, lost, named } = await books(chats);
    const left = [...files.keys()].filter((k) => !named.includes(k)).length;
    show('A', { heard, told, wrong, cards, lost, left, faults: faults(start) });
    expect([wrong, lost, left]).toEqual([[], 0, 0]);
  }, 900_000);

  it('B: 120 rounds, an account goes in the same instant as opposite orders under two keys and a second try', async () => {
    const stats = {};
    const wrong = [];
    for (let r = 0; r < 120; r += 1) {
      files.clear();
      const start = said.length;
      const ids = await team();
      const gone = pick(['client', 'coach', 'member']);
      const by = pick(['client', 'client', 'coach', 'member']);
      const who = by === 'client' ? { id: ids.client, role: 'student', chat: '/messages' } : coachOf(ids[by], ids.client);
      const reply = r % 2 === 1;
      let more = {};
      if (reply) {
        const target = await call(who, 'POST', who.chat, { body: 'Hi', client_message_id: randomUUID() });
        more = { reply_to_id: target.body.id };
      }
      const photos = [await photo(who), await photo(who), await photo(who)];
      storage.slow = pick([0, 3, 8]);
      const key = randomUUID();
      const spread = pick([0, 20, 80]);
      const wait = () => pause(Math.random() * spread);
      const all = [
        wait().then(() => send(who, photos, key, more)),
        wait().then(() => send(who, [...photos].reverse(), randomUUID(), more)),
        wait().then(() => send(who, photos, key, more)),
      ];
      const erasing = wait().then(() => erase(ids[gone])).catch((e) => `failed ${e.code ?? e.name} ${String(e.message).slice(-160)}`);
      const answers = await Promise.all(all);
      const outcome = await erasing;
      storage.slow = 0;
      const label = `${reply ? 'reply' : 'plain'}`;
      for (const a of answers) count(stats, `${label} ${says(a)}`);
      count(stats, `erase ${outcome}`);
      if (answers.some((a) => a.status === 500)) wrong.push([r, gone, by, label, faults(start)[0]]);
      await job();
      const { lost, named } = await books([ids.client]);
      const left = [...files.keys()].filter((k) => !named.includes(k)).length;
      const ofGone = named.filter((k) => k.startsWith(ids[gone])).length;
      const kept = await db.coachMessage.count({ where: { client_id: ids.client } });
      if (lost || left || ofGone || (gone === 'client' && kept)) wrong.push([r, gone, by, { lost, left, ofGone, kept }]);
      const [again] = [await send(who, photos, key, more)];
      count(stats, `after: ${gone} gone, ${by}: ${says(again)}`);
    }
    show('B', { stats, wrong });
    expect(wrong.filter((w) => !(w[3] === 'reply'))).toEqual([]);
  }, 900_000);

  it('C: every refusal of the second look beside the answer of the route after the event, and what a stranger hears', async () => {
    const bare = ({ status, body }) => {
      const { timestamp, request_id, requestId, path, ...rest } = body;
      return JSON.stringify({ status, ...rest });
    };
    const rows = [];
    const events = {
      senderBlocks: ({ me, other }) => db.userBlock.create({ data: { blocker_id: me, blocked_id: other } }),
      otherBlocks: ({ me, other }) => db.userBlock.create({ data: { blocker_id: other, blocked_id: me } }),
      moves: ({ client }) => db.user.update({ where: { id: client }, data: { coach_id: N } }),
      leaves: ({ client }) => db.user.update({ where: { id: client }, data: { coach_id: null } }),
      offTeam: ({ client }) => db.subCoachAssignment.updateMany({ where: { client_id: client }, data: { unassigned_at: new Date() } }),
      movesAndBlocks: async ({ me, other, client }) => {
        await db.user.update({ where: { id: client }, data: { coach_id: N } });
        await db.userBlock.create({ data: { blocker_id: other, blocked_id: me } });
      },
    };
    const strangersChat = await person('student', N);
    const stranger = { id: N, role: 'coach', chat: `/coach/clients/${strangersChat}/messages` };
    for (const [name, run] of Object.entries(events)) {
      for (const by of ['client', 'coach', 'member']) {
        for (const at of ['read', 'copy']) {
          const ids = await team();
          const who = by === 'client' ? { id: ids.client, role: 'student', chat: '/messages' } : coachOf(ids[by], ids.client);
          const other = by === 'client' ? ids.coach : ids.client;
          const [one, two] = [[await photo(who)], [await photo(who)]];
          const key = randomUUID();
          const foreign = [await photo(stranger), await photo(stranger), await photo(stranger)];
          const into = (chat, p) => call({ ...stranger, chat }, 'POST', chat, { photos: [p], client_message_id: randomUUID() });
          const before = name.startsWith('moves') ? null : await into(`/coach/clients/${ids.client}/messages`, foreign[0]);
          let second;
          storage.meanwhile = { at: new RegExp(`^${at}`), run: async () => { if (at === 'copy') { second = send(who, one, key); await pause(40); } await run({ me: who.id, other, client: ids.client }); } };
          const during = await send(who, one, key);
          const retry = await second;
          const after = await send(who, two);
          const strange = name.startsWith('moves') ? null : await into(`/coach/clients/${ids.client}/messages`, foreign[1]);
          const nobody = await into(`/coach/clients/${randomUUID()}/messages`, foreign[2]);
          const same = bare(during) === bare(after);
          const strangerSame = !strange || (bare(strange) === bare(before) && bare(strange) === bare(nobody));
          rows.push({ name, by, at, during: says(during), after: says(after), same, retry: retry ? says(retry) : '-', strangerSame, saved: await db.coachMessage.count({ where: { client_id: ids.client } }) });
        }
      }
    }
    show('C', rows.map((r) => Object.values(r).join(' | ')));
    show('C bodies differ', rows.filter((r) => !r.same || !r.strangerSame || r.saved));
    // No key, link or file name in an answer that is a refusal, in a line, in a push or a ping.
    const leak = said.filter((s) => /\.sent\.jpg/.test(s) && !/"photos"/.test(s));
    const told = JSON.stringify([push.mock.calls, ping.mock.calls]);
    show('C leak', { leak: leak.slice(0, 3).map((s) => s.slice(0, 200)), told: /\.jpg|s\.test/.test(told), logs: said.filter((s) => s.startsWith('log:')).length, logsWithKey: said.filter((s) => s.startsWith('log:') && /\.jpg|s\.test/.test(s)).length });
    expect(rows.filter((r) => !r.strangerSame || r.saved)).toEqual([]);
  }, 300_000);

  it('D: a reply that waits for the deletion, photo and words', async () => {
    const out = [];
    for (const gone of ['client', 'coach']) for (const by of ['client', 'coach']) for (const kind of ['photo', 'words']) for (const reply of [false, true]) {
      const ids = await team();
      const who = by === 'client' ? { id: ids.client, role: 'student', chat: '/messages' } : coachOf(ids[by], ids.client);
      const target = await call(who, 'POST', who.chat, { body: 'Hi', client_message_id: randomUUID() });
      const more = reply ? { reply_to_id: target.body.id } : {};
      const what = kind === 'photo' ? { photos: [await photo(who)] } : { body: 'Words' };
      const start = said.length;
      let sending;
      const last = async () => {
        sending = call(who, 'POST', who.chat, { ...what, client_message_id: randomUUID(), ...more });
        await held();
        return quiet();
      };
      const outcome = await erase(ids[gone], last);
      const answer = await sending;
      out.push(`${gone} gone, ${kind} of the ${by}${reply ? ' as a reply' : ''}: ${says(answer)} (${outcome}) ${faults(start)[0] ?? ''}`);
    }
    show('D', out);
  }, 300_000);

  it('E: the row waits 17 seconds behind a lock, two tries; then a copy of 17 seconds, two tries', async () => {
    const out = [];
    for (const way of ['lock', 'copy']) {
      const chat = await newChat();
      const [photos, key] = [[await photo(chat.client)], randomUUID()];
      let lock = Promise.resolve();
      if (way === 'lock') {
        lock = db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${chat.id} FOR UPDATE`;
          await pause(17_000);
        }, { timeout: 30_000 });
        await pause(50);
      } else storage.meanwhile = { at: /^copy/, run: () => pause(17_000) };
      const t0 = Date.now();
      const timed = async (p) => { const a = await p; return `${says(a)} after ${Math.round((Date.now() - t0) / 100) / 10} s`; };
      const answers = await Promise.all([timed(send(chat.client, photos, key)), timed(pause(300).then(() => send(chat.client, photos, key)))]);
      await lock;
      const rows = await db.coachMessage.count({ where: { client_id: chat.id } });
      const last = await send(chat.client, [await photo(chat.client)], key);
      out.push([way, ...answers, `rows ${rows}`, `then ${says(last)}`, `rows ${await db.coachMessage.count({ where: { client_id: chat.id } })}`]);
    }
    show('E', out);
  }, 120_000);

  it('F: ten tries of one message while its copy takes 4 seconds, and what another person waits', async () => {
    const [chat, else_] = [await newChat(), await newChat()];
    const [photos, key] = [[await photo(chat.client)], randomUUID()];
    storage.meanwhile = { at: /^copy/, run: () => pause(4_000) };
    const first = send(chat.client, photos, key);
    await pause(200);
    const more = Array.from({ length: 10 }, () => send(chat.client, photos, key));
    await pause(200);
    const t0 = Date.now();
    const words = await call(else_.client, 'POST', '/messages', { body: 'Hi' });
    const waited = Date.now() - t0;
    const heard = {};
    for (const a of [await first, ...(await Promise.all(more))]) count(heard, says(a));
    show('F', { heard, words: says(words), waited, rows: await db.coachMessage.count({ where: { client_id: chat.id } }) });
  }, 120_000);

  it('G: one upload and one message key into two chats at the same moment, 40 times', async () => {
    const heard = {};
    for (let i = 0; i < 40; i += 1) {
      const [a, b] = [await newChat(), await newChat()];
      const [photos, key] = [[await photo(a.coach)], randomUUID()];
      storage.slow = pick([0, 5]);
      const answers = await Promise.all([send(a.coach, photos, key), pause(rand(20)).then(() => send(b.coach, photos, key))]);
      storage.slow = 0;
      count(heard, answers.map(says).sort().join(', '));
    }
    show('G', heard);
    expect(Object.keys(heard).filter((k) => k.includes('500'))).toEqual([]);
  }, 120_000);
});
