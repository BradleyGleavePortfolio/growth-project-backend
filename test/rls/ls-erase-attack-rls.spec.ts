/**
 * CHAT-PHOTO-ERASE-BE (#203-D117 op 1): account deletion and the data download know the photos of the coach chat.
 *
 * The real AccountDeletionService, with its manifest, its storage and the erasure ledger with the 10-minute job, and
 * the real DataExportService on a replayed Postgres; the real ChatPhotosService saves the photos. Only the sign-in,
 * storage, Stripe and the vendors are replaced. The world is test/utils/chat-photo-world.ts. Runs in rls-live-tests.
 */
import {
  both,
  bucket,
  chatPhotoWorld,
  files,
  JPEG,
  type Json,
  linkTo,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import {
  COMMUNITY_IMAGES_BUCKET,
  CommunityImageStore,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { DataExportService } from '../../src/data-export/data-export.service';
import { type ChatPhotoInput, ChatPhotosService } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Deps = ConstructorParameters<typeof AccountDeletionService>;
type Write = Parameters<ChatPhotosService['save']>[3];
/** One call of a transaction: `model.method`, what it was given and how many rows it read. */
type Call = { call: string; args: Json; rows?: number };
type Run = (tx: unknown) => Promise<unknown>;

/** A person's folder as storage lists it; the voice bucket is empty. */
const list = async (folder: string, { limit, offset }: { limit: number; offset: number }) => {
  const names = [...files.keys()].filter((key) => key.startsWith(`${folder}/`));
  const page = names.slice(offset, offset + limit);
  return { data: page.map((key) => ({ name: key.slice(folder.length + 1) })), error: null };
};
const nothing = { list: async () => ({ data: [], error: null }) };
const supabaseClient = {
  auth: { admin: { deleteUser: async () => ({ error: null }) } },
  storage: {
    ...supabase.getClient().storage,
    from: (name: string) => (name === COMMUNITY_IMAGES_BUCKET ? { ...bucket, list } : nothing),
  },
};
const stored = cast<Deps[3]>({ getClient: () => supabaseClient });

(DB_URL ? describe : describe.skip)('LS attack: photos go with the account', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, server, person, call, ledger, said, photo, coachOf } = world;
  const service = () =>
    cast<{ get: (t: unknown) => ChatPhotosService }>(server.app).get(ChatPhotosService);

  /** A head coach with a team member; `client` adds a client whom both coach. */
  const team = async () => {
    const coach = await person('coach', null);
    const member = await person('coach', coach);
    await db.teamSubCoachAssignment.create({
      data: { head_coach_id: coach, sub_coach_id: member },
    });
    const client = async () => {
      const client_id = await person('student', coach);
      await db.subCoachAssignment.create({
        data: { head_coach_id: coach, sub_coach_id: member, client_id },
      });
      return client_id;
    };
    return { coach, member, client };
  };
  type Chat = { coach_id: string; client_id: string };
  /** A photo message, saved as a send saves it, and every object it leaves in storage. */
  const send = async (chat: Chat, sender_id: string, n = 1, words: string | null = null) => {
    const photos: ChatPhotoInput[] = [];
    while (photos.length < n) {
      const { key } = await service().uploadUrl(sender_id);
      files.set(key, JPEG);
      photos.push({ key, width: 800, height: 600 });
    }
    const write: Write = (tx, made) =>
      tx.coachMessage.create({ data: { ...chat, sender_id, ...made } });
    const { id } = await service().save(sender_id, photos, words, write);
    return { id, objects: both(photos) };
  };
  const write = (chat: Chat, sender_id: string | null, more: Partial<Json> = {}) =>
    db.coachMessage.create({ data: { ...chat, sender_id, body: 'Words', ...more } });
  const cardOf = (card_type: string, snapshot: Prisma.InputJsonObject) => ({
    card: { create: { card_type, snapshot } },
  });
  const cards = (chats: Chat[]) =>
    db.coachMessageCard.findMany({
      where: { message: { client_id: { in: chats.map((c) => c.client_id) } } },
      orderBy: { id: 'asc' },
    });
  const there = (keys: string[]) => keys.filter((key) => files.has(key));
  /** What the 10-minute job still has to erase. A closed row erases nothing. */
  const due = async (keys: string[]) => (await ledger(keys)).filter((row) => !row.completed_at);

  /** The database for a deletion, with every model call of its transaction written down in order. */
  const watched = (calls: Call[]) => {
    const model = (name: string, delegate: object) =>
      new Proxy(
        {},
        {
          get: (_t, method) => async (args: Json) => {
            const seen: Call = { call: `${name}.${String(method)}`, args };
            calls.push(seen);
            const got: unknown = await Reflect.get(delegate, method).call(delegate, args);
            if (Array.isArray(got)) seen.rows = got.length;
            return got;
          },
        },
      );
    const seen = (tx: object) =>
      new Proxy(
        {},
        {
          get: (_t, key) => {
            const value: unknown = Reflect.get(tx, key);
            if (typeof value === 'function') return value.bind(tx);
            return typeof value === 'object' && value ? model(String(key), value) : value;
          },
        },
      );
    return new Proxy(
      {},
      {
        get: (_t, key) => {
          if (key === '$transaction')
            return (run: Run, options: { timeout?: number }) =>
              db.$transaction((tx) => run(seen(tx)), options);
          const value: unknown = Reflect.get(db, key);
          return typeof value === 'function' ? value.bind(db) : value;
        },
      },
    );
  };
  const quiet = async () => ({ canceled: 0, alreadyInactive: 0 });
  /** Deletes the account as the nightly run does; `stripe` is the last step before the commit. */
  const erase = async (
    userId: string,
    calls: Call[] = [],
    stripe: () => Promise<unknown> = quiet,
  ) => {
    const config = cast<Deps[2]>({ get: () => undefined });
    const deletion = new AccountDeletionService(
      cast<Deps[0]>(watched(calls)),
      cast<Deps[1]>({ write: async () => undefined }),
      config,
      stored,
      cast<Deps[4]>({}),
      new AccountDeletionStorageService(config, stored, cast({})),
      cast<Deps[6]>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: stripe,
      }),
      cast<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    const { outcome } = await deletion.finalizeUserDeletion(userId, { mode: 'admin' });
    return outcome;
  };
  /** The 10-minute job, some minutes later. */
  const job = () =>
    new VoiceErasureService(
      cast(db),
      new VoiceUploadProvider(stored),
      new CommunityImageStore(stored),
    ).retryDue(new Date(Date.now() + 600_000));

  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const say = (what: string, value: unknown) =>
    process.stdout.write(`\nLSX ${what}: ${JSON.stringify(value)}\n`);
  const asClient = (id: string) => ({ id, role: 'student', chat: '/messages' }) as const;
  const folderOf = (id: string) => [...files.keys()].filter((k) => k.startsWith(`${id}/`));
  const build = async (who: string) => {
    const exporter = new DataExportService(cast(db));
    const run = cast<(who: string, id: string) => Promise<{ buffer: Buffer }>>(
      Reflect.get(exporter, '_buildArchive'),
    );
    const text = (await run.call(exporter, who, randomUUID())).buffer.toString('utf8');
    return { text, messages: cast<{ coach_messages: Json[] }>(JSON.parse(text)).coach_messages };
  };
  afterAll(() => {
    const logs = said.filter((line) => line.startsWith('log: '));
    say('log lines', logs.length);
    say('log lines that hold a key or a link', logs.filter((l) => /\.jpg|s\.test/.test(l)));
  });

  it('1 a client who changed coach and whose team member left earlier: photos of all of them go, nobody else loses one', async () => {
    const old = await team();
    const now = await team();
    const id = await old.client();
    const before = { coach_id: old.coach, client_id: id };
    const sent = [
      await send(before, id, 3),
      await send(before, old.coach, 3),
      await send(before, old.member, 2),
    ];
    await db.subCoachAssignment.deleteMany({ where: { client_id: id } });
    await db.user.update({ where: { id }, data: { coach_id: now.coach } });
    const after = { coach_id: now.coach, client_id: id };
    sent.push(await send(after, id), await send(after, now.coach, 2));
    const others = [];
    for (const t of [old, now]) {
      const chat = { coach_id: t.coach, client_id: await t.client() };
      others.push(await send(chat, t.coach, 2), await send(chat, t.member), await send(chat, chat.client_id));
    }
    // An upload of the coach that was never sent, and one of the client.
    const unsent = (await photo(coachOf(now.coach, id))).key;
    const mine = (await photo(asClient(id))).key;
    expect(await erase(id)).toBe('finalized');
    await job();
    expect(there(sent.flatMap((m) => m.objects))).toEqual([]);
    expect(folderOf(id)).toEqual([]);
    expect(files.has(mine)).toBe(false);
    expect(files.has(unsent)).toBe(true);
    const keep = others.flatMap((m) => m.objects);
    expect(there(keep)).toEqual(keep);
    expect(await due(keep)).toEqual([]);
  });

  it('2 a message deleted while storage was down, then the account of either: the files go all the same', async () => {
    for (const who of ['client', 'coach'] as const) {
      const { coach, client } = await team();
      const chat = { coach_id: coach, client_id: await client() };
      const theirs = await send(chat, coach, 2);
      const own = await send(chat, chat.client_id, 2);
      storage.down = /^remove/;
      const gone = await call(coachOf(coach, chat.client_id), 'DELETE', `/coach/clients/${chat.client_id}/messages/${theirs.id}`);
      const goneToo = await call(asClient(chat.client_id), 'DELETE', `/messages/${own.id}`);
      expect([gone.status, goneToo.status]).toEqual([200, 200]);
      const all = [...theirs.objects, ...own.objects];
      expect(there(all)).toHaveLength(all.length);
      // Storage is still down while the account goes.
      expect(await erase(who === 'client' ? chat.client_id : coach)).toBe('finalized');
      storage.down = null;
      for (let i = 0; i < 3; i += 1) await job();
      say(`2 ${who}: files left`, there(all).length);
      expect(there(all)).toEqual([]);
    }
  });

  it('3 the client and the coach are deleted at the same moment, eight times', async () => {
    const seen: string[] = [];
    for (let round = 0; round < 8; round += 1) {
      const { coach, member, client } = await team();
      const chat = { coach_id: coach, client_id: await client() };
      const other = { coach_id: coach, client_id: await client() };
      const both2 = [];
      for (let i = 0; i < 4; i += 1) both2.push(await send(chat, coach, 2), await send(chat, chat.client_id));
      both2.push(await send(chat, member));
      const kept = [await send(other, other.client_id, 2), await send(other, member)];
      const lost = await send(other, coach);
      const people = [chat.client_id, coach];
      const first = await Promise.allSettled(people.map((id) => erase(id)));
      for (const [i, r] of first.entries()) {
        seen.push(r.status === 'fulfilled' ? r.value : `failed ${/deadlock|40P01|P2034/.test(String(r.reason)) ? 'deadlock' : String(r.reason).slice(-160)}`);
        if (r.status === 'rejected') expect(await erase(people[i])).toBe('finalized');
      }
      await job();
      expect(there([...both2, lost].flatMap((m) => m.objects))).toEqual([]);
      const keep = kept.flatMap((m) => m.objects);
      expect(there(keep)).toEqual(keep);
      expect(await cards([chat])).toEqual([]);
      expect((await cards([other])).map((c) => c.message_id).sort()).toEqual(kept.map((m) => m.id).sort());
    }
    say('3 outcomes', seen);
  });

  it('4 a coach deletes a photo message in the very moment the client is deleted, eight times', async () => {
    const seen: unknown[] = [];
    for (let round = 0; round < 8; round += 1) {
      const { coach, client } = await team();
      const chat = { coach_id: coach, client_id: await client() };
      const sent = [await send(chat, coach, 3), await send(chat, coach, 3)];
      const del = () =>
        call(coachOf(coach, chat.client_id), 'DELETE', `/coach/clients/${chat.client_id}/messages/${sent[round % 2].id}`);
      const wait = round * 4;
      const [a, b] = await Promise.allSettled([erase(chat.client_id), later(wait).then(del)]);
      seen.push([a.status === 'fulfilled' ? a.value : String(a.reason).slice(-120), b.status === 'fulfilled' ? b.value.status : String(b.reason).slice(-120)]);
      if (a.status === 'rejected') expect(await erase(chat.client_id)).toBe('finalized');
      await job();
      expect(there(sent.flatMap((m) => m.objects))).toEqual([]);
    }
    say('4 outcomes', seen);
  });

  it.each(['client', 'coach'] as const)('5 a photo the %s sends while the own account is being deleted', async (who) => {
    const { coach, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    await send(chat, chat.client_id);
    const me = who === 'client' ? asClient(chat.client_id) : coachOf(coach, chat.client_id);
    const p = await photo(me);
    let sending: Promise<{ status: number; body: Json }> | undefined;
    let words: Promise<{ status: number; body: Json }> | undefined;
    const last = async () => {
      sending = call(me, 'POST', me.chat, { photos: [p], client_message_id: randomUUID() });
      words = call(me, 'POST', me.chat, { body: 'Late words', client_message_id: randomUUID() });
      await later(700);
      return quiet();
    };
    expect(await erase(me.id, [], last)).toBe('finalized');
    const answers = [(await sending)?.status, (await words)?.status];
    await job();
    await job();
    const rows = await db.coachMessage.findMany({ where: { sender_id: me.id }, include: { card: true } });
    say(`5 ${who}: answers`, answers);
    say(`5 ${who}: files of the deleted person left`, folderOf(me.id).length);
    say(`5 ${who}: messages after the deletion`, rows.map((r) => [r.body, r.card?.card_type ?? null]));
    say(`5 ${who}: ledger`, (await ledger([p.key, p.key.replace('.jpg', '.sent.jpg')])).map((r) => [r.kind, !!r.completed_at, r.last_error]));
    say(`5 ${who}: a second run`, await erase(me.id));
  });

  it("6 after the head coach's account is gone: what the client opens, and what the download holds", async () => {
    const { coach, member, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    const own = await send(chat, chat.client_id, 2, 'Is this deep enough?');
    await send(chat, coach, 2, 'Like this');
    await send(chat, member);
    expect(await erase(coach)).toBe('finalized');
    await job();
    const read = await call(asClient(chat.client_id), 'GET', '/messages');
    say('6 the client reads the chat', [read.status, read.body]);
    const theirs = await call(coachOf(member, chat.client_id), 'GET', `/coach/clients/${chat.client_id}/messages`);
    say('6 the team member reads the chat', [theirs.status]);
    const { text, messages } = await build(chat.client_id);
    say('6 download', messages.map((m) => Object.keys(m).filter((k) => /photo|redacted|card|snapshot/.test(k))));
    const mine = messages.find((m) => m.id === own.id);
    const size = { width: 800, height: 600, size_bytes: JPEG.bytes.length };
    expect(mine?.photos).toEqual([size, size]);
    expect(messages.filter((m) => m.redacted)).toHaveLength(2);
    expect(text).not.toMatch(/\.jpg|s\.test|community-images|image_object/);
    expect(there(own.objects)).toEqual(own.objects);
  });

  it('7 three hundred photos over the real save, the job runs beside the deletion, and storage fails for a while', async () => {
    const { coach, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    const other = { coach_id: coach, client_id: await client() };
    const sent = [];
    for (let i = 0; i < 100; i += 1) sent.push(await send(chat, coach, 3));
    const kept = await send(other, coach, 3);
    const objects = sent.flatMap((m) => m.objects);
    expect(objects).toHaveLength(600);
    storage.down = /^(remove|info) .*[0-3]\.(sent\.)?jpg$/;
    const [done] = await Promise.all([erase(chat.client_id), later(600).then(job), later(900).then(job)]);
    expect(done).toBe('finalized');
    say('7 files left while storage fails for some', there(objects).length);
    storage.down = null;
    let runs = 0;
    while (there(objects).length > 0 && runs < 20) {
      await new VoiceErasureService(cast(db), new VoiceUploadProvider(stored), new CommunityImageStore(stored)).retryDue(
        new Date(Date.now() + 7 * 3_600_000),
      );
      runs += 1;
    }
    say('7 runs of the job until all are gone', runs);
    expect(there(objects)).toEqual([]);
    expect(await due(objects)).toEqual([]);
    expect(there(kept.objects)).toEqual(kept.objects);
  }, 240_000);
});
