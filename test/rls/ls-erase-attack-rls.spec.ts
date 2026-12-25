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

  it.each(['client', 'coach'] as const)('8 the copy of a photo the %s sends takes 1.5 s while the own account is being deleted', async (who) => {
    const { coach, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    await send(chat, chat.client_id);
    const me = who === 'client' ? asClient(chat.client_id) : coachOf(coach, chat.client_id);
    const p = await photo(me);
    let sending: Promise<{ status: number; body: Json }> | undefined;
    const last = async () => {
      storage.meanwhile = { at: /^copy /, run: () => later(1500) };
      sending = call(me, 'POST', me.chat, { photos: [p], client_message_id: randomUUID() });
      await later(300);
      return quiet();
    };
    expect(await erase(me.id, [], last)).toBe('finalized');
    say(`8 ${who}: answer`, (await sending)?.status);
    for (let i = 0; i < 3; i += 1) {
      await new VoiceErasureService(cast(db), new VoiceUploadProvider(stored), new CommunityImageStore(stored)).retryDue(
        new Date(Date.now() + 30 * 86_400_000),
      );
    }
    const rows = await db.coachMessage.findMany({ where: { sender_id: me.id }, include: { card: true } });
    say(`8 ${who}: files of the deleted person left for good`, folderOf(me.id).map((k) => k.replace(/^.*(\.sent)?\.jpg$/, (x) => (x.endsWith('.sent.jpg') ? 'sent copy' : 'upload'))));
    say(`8 ${who}: cards of the deleted person`, rows.map((r) => r.card?.card_type ?? null));
    say(`8 ${who}: open work`, await db.communityVoiceErasure.count({ where: { completed_at: null, target: { startsWith: me.id } } }));
  });

  it('9 why the delete of a message answers 500 while the client is being deleted', async () => {
    const { coach, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    const sent = [await send(chat, coach, 3), await send(chat, coach, 3)];
    const from = said.length;
    const del = later(16).then(() =>
      call(coachOf(coach, chat.client_id), 'DELETE', `/coach/clients/${chat.client_id}/messages/${sent[0].id}`),
    );
    const [a, b] = await Promise.all([erase(chat.client_id), del]);
    say('9', [a, b.status, JSON.stringify(b.body).slice(0, 200)]);
    say('9 log', said.slice(from).filter((l) => /deadlock|40P01|P20|rror/.test(l)).map((l) => l.replace(/\s+/g, ' ').slice(0, 400)));
    expect(there(sent.flatMap((m) => m.objects))).toEqual([]);
  });
});
