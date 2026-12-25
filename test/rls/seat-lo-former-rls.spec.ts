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
import type { CoachMessageCard, Prisma } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service.m04';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import {
  COMMUNITY_IMAGES_BUCKET,
  CommunityImageStore,
  mintImageKey,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { recordVoiceErasures, VoiceErasureService } from '../../src/community/voice/voice-erasure';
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

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-ERASE-BE: photos go with the account', () => {
  const world = chatPhotoWorld(DB_URL);
  const { db, server, person, call, ledger, coachOf } = world;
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

  const get = async (who: { id: string; role: 'coach' | 'student'; chat: string }) => {
    const { status, body } = await call(who, 'GET', who.chat);
    return { status, body };
  };
  const later = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));
  const allCards = () => db.coachMessageCard.count({ where: { card_type: 'photo' } });
  const folder = (id: string) => [...files.keys()].filter((k) => k.startsWith(`${id}/`));

  it('LO1 a client who changed coach is deleted: photos of the former coach go too, that coach keeps those of another client', async () => {
    const [a, b] = [await team(), await team()];
    const id = await a.client();
    const stays = await a.client();
    const before = { coach_id: a.coach, client_id: id };
    const old = [await send(before, a.coach, 3), await send(before, a.member), await send(before, id)];
    const kept = await send({ coach_id: a.coach, client_id: stays }, a.coach, 2);
    await db.user.update({ where: { id }, data: { coach_id: b.coach } });
    const now = await send({ coach_id: b.coach, client_id: id }, b.coach, 2);
    expect(await erase(id)).toBe('finalized');
    await job();
    expect(there([...old, now].flatMap((m) => m.objects))).toEqual([]);
    expect(there(kept.objects)).toEqual(kept.objects);
    expect([await due(kept.objects), await due([...old, now].flatMap((m) => m.objects))]).toEqual([[], []]);
  });

  it('LO2 what the app answers a client whose head coach is gone (texts and photos), and after a new coach', async () => {
    const { coach, client } = await team();
    const id = await client();
    const chat = { coach_id: coach, client_id: id };
    const mine = await send(chat, id, 2, 'My knee');
    await send(chat, coach, 2);
    await write(chat, id);
    const me = { id, role: 'student', chat: '/messages' } as const;
    expect((await get(me)).status).toBe(200);
    expect(await erase(coach)).toBe('finalized');
    await job();
    const gone = await get(me);
    const next = await team();
    await db.user.update({ where: { id }, data: { coach_id: next.coach } });
    const after = await get(me);
    const answers = JSON.stringify([gone, after, there(mine.objects).length]);
    process.stdout.write(`\nLOSEEN2 ${answers}\n`);
  });

  it('LO3 both leave, in both orders: no file, no card and no open work of either is left', async () => {
    for (const first of ['client', 'coach'] as const) {
      const { coach, member, client } = await team();
      const id = await client();
      const chat = { coach_id: coach, client_id: id };
      const all = [
        await send(chat, id, 3, 'Words'),
        await send(chat, coach, 2),
        await send(chat, member),
        await send(chat, id),
      ];
      const objects = all.flatMap((m) => m.objects);
      for (const who of first === 'client' ? [id, coach, member] : [coach, id, member]) {
        expect(await erase(who)).toBe('finalized');
      }
      await job();
      expect([there(objects), folder(id), folder(coach), folder(member)]).toEqual([[], [], [], []]);
      expect(await due(objects)).toEqual([]);
      expect(await db.coachMessageCard.count({ where: { message_id: { in: all.map((m) => m.id) } } })).toBe(0);
    }
  });

  it('LO4 a second run of a finished deletion records and erases nothing', async () => {
    const { coach, client } = await team();
    const id = await client();
    const chat = { coach_id: coach, client_id: id };
    const theirs = await send(chat, coach, 2);
    await send(chat, id);
    expect(await erase(id)).toBe('finalized');
    const before = await ledger(theirs.objects);
    const cardsBefore = await allCards();
    const calls: Call[] = [];
    expect(await erase(id, calls)).toBe('skipped');
    expect(calls.filter((c) => /create|update|delete|upsert/i.test(c.call))).toEqual([]);
    expect(await ledger(theirs.objects)).toEqual(before);
    expect(await allCards()).toBe(cardsBefore);
  });

  it('LO5 words and a photo on their way while the deletion of the client runs: what is left', async () => {
    const seen: Json = {};
    for (const who of ['coach', 'client'] as const) {
      for (const what of ['photo', 'words'] as const) {
        const { coach, client } = await team();
        const id = await client();
        const sender = who === 'coach' ? coach : id;
        const from = who === 'coach' ? coachOf(coach, id) : ({ id, role: 'student', chat: '/messages' } as const);
        const photos = what === 'photo' ? [await world.photo(from)] : undefined;
        let sending: Promise<{ status: number }> | null = null;
        const midway = async () => {
          storage.meanwhile = { at: /^copy/, run: () => later(3000) };
          const body = photos ? { photos } : { body: 'On its way' };
          sending = call(from, 'POST', from.chat, { ...body, client_message_id: randomUUID() });
          await later(1500);
          return quiet();
        };
        expect(await erase(id, [], midway)).toBe('finalized');
        const answer = await cast<Promise<{ status: number }>>(sending);
        await job();
        seen[`${who} ${what}`] = {
          answer: answer.status,
          messages: await db.coachMessage.count({ where: { client_id: id } }),
          files: folder(sender).map((k) => (k.endsWith('.sent.jpg') ? 'copy' : 'upload')),
          open: photos ? (await due(both(photos))).length : 0,
        };
        storage.meanwhile = null;
      }
    }
    process.stdout.write(`\nLOSEEN5 ${JSON.stringify(seen)}\n`);
  }, 90_000);

  it('LO6 the download of a team member holds their own photos by details; nobody sees a key', async () => {
    const { coach, member, client } = await team();
    const id = await client();
    const chat = { coach_id: coach, client_id: id };
    await send(chat, member, 3, 'Like this');
    await send(chat, coach);
    await send(chat, id);
    const exporter = new DataExportService(cast(db));
    const build = cast<(who: string, id: string) => Promise<{ buffer: Buffer }>>(
      Reflect.get(exporter, '_buildArchive'),
    );
    const counts: Json = {};
    for (const [name, who] of Object.entries({ client: id, coach, member })) {
      const text = (await build.call(exporter, who, randomUUID())).buffer.toString('utf8');
      expect(text).not.toMatch(/\.jpg|s\.test|community-images|"snapshot"|card_type/);
      const rows = cast<{ coach_messages: Json[] }>(JSON.parse(text)).coach_messages;
      counts[name] = rows.map((r) => (r.redacted ? Object.keys(r).join() : cast<Json[]>(r.photos ?? []).length));
    }
    process.stdout.write(`\nLOSEEN6 ${JSON.stringify(counts)}\n`);
  });

  it('LO7 another job holds the ledger row of a photo for a moment: the deletion waits and ends well', async () => {
    const { coach, client } = await team();
    const id = await client();
    const chat = { coach_id: coach, client_id: id };
    const sent = await send(chat, coach, 3);
    // Another job holds the ledger row of one copy for a moment: the deletion waits and ends well.
    const holding = db.$transaction(
      async (tx) => {
        await tx.communityVoiceErasure.updateMany({
          where: { target: sent.objects[1] },
          data: { last_error: 'held' },
        });
        await later(1500);
      },
      { timeout: 10_000 },
    );
    await later(200);
    expect(await erase(id)).toBe('finalized');
    await holding;
    await job();
    expect(there(sent.objects)).toEqual([]);
    expect(await due(sent.objects)).toEqual([]);
  });
});
