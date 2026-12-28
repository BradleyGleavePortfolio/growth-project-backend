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
  LINK_DIES,
  linkTo,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import type { CoachMessageCard, Prisma } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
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
  const { db, server, person, coachOf, call, photo, ledger, held } = world;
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
  /** Nothing closes these chats while a photo is saved. */
  const open = async () => undefined;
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
    const { id } = await service().save(sender_id, photos, words, write, open);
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
  const job = (at = Date.now() + 600_000) =>
    new VoiceErasureService(
      cast(db),
      new VoiceUploadProvider(stored),
      new CommunityImageStore(stored),
    ).retryDue(new Date(at));

  it("a client is deleted: every photo of that chat goes, whoever sent it, and another client's stay", async () => {
    const { coach, member, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    const other = { coach_id: coach, client_id: await client() };
    const own = await send(chat, chat.client_id, 2);
    const theirs = [await send(chat, coach, 2, 'Like this'), await send(chat, member)];
    const kept = [await send(other, coach, 2), await send(other, other.client_id)];
    const before = await cards([other]);
    const foreign = theirs.flatMap((m) => m.objects);
    const elsewhere = kept.flatMap((m) => m.objects);
    // Storage refuses one photo of the coach on the first try.
    storage.down = new RegExp(`^remove ${foreign[0]}`);
    const calls: Call[] = [];
    expect(await erase(chat.client_id, calls)).toBe('finalized');

    // The folder and both objects of each photo are written down before the first row goes.
    const recorded = calls.flatMap(({ call: name, args }, at) => {
      const { kind, target, reason } = cast<Record<string, string>>(args?.create ?? {});
      return name === 'communityVoiceErasure.upsert' ? [{ kind, target, reason, at }] : [];
    });
    const why = { reason: 'account_deletion', at: expect.any(Number) };
    expect(recorded).toHaveLength(2 + foreign.length);
    expect(recorded).toEqual(
      expect.arrayContaining([
        { kind: 'image_folder', target: chat.client_id, ...why },
        ...foreign.map((target) => ({ kind: 'image_object', target, ...why })),
      ]),
    );
    const firstRow = calls.findIndex(
      (c) => /\.(delete|update)/.test(c.call) && !/Voice/.test(c.call),
    );
    expect(firstRow).toBeGreaterThan(Math.max(...recorded.map((r) => r.at)));

    expect(there([...own.objects, ...foreign])).toEqual([foreign[0]]);
    storage.down = null;
    await job();
    expect(there([...own.objects, ...foreign])).toEqual([]);
    // One closed row for each object. The row the send closed for its copy ('kept') is worked off anew.
    const rowsOf = (await ledger(foreign)).map((row) => [
      row.reason,
      row.completed_at,
      row.last_error,
    ]);
    expect(rowsOf).toEqual(foreign.map(() => ['account_deletion', expect.any(Date), null]));
    expect(await db.coachMessage.count({ where: { client_id: chat.client_id } })).toBe(0);

    // The other chat still opens every photo.
    expect([there(elsewhere), await due(elsewhere)]).toEqual([elsewhere, []]);
    expect(await cards([other])).toEqual(before);
    const include = { card: true };
    const rows = await db.coachMessage.findMany({ where: other, include });
    const seen = JSON.stringify([...(await service().views(rows)).values()]);
    for (const key of elsewhere.filter((k) => k.endsWith('.sent.jpg'))) {
      expect(seen).toContain(linkTo(key));
    }
  });

  it('a client who had another coach before is deleted: the photos of both coaches go', async () => {
    const [former, today] = [await team(), await team()];
    const client_id = await former.client();
    const first = await send({ coach_id: former.coach, client_id }, former.coach);
    await db.user.update({ where: { id: client_id }, data: { coach_id: today.coach } });
    const second = await send({ coach_id: today.coach, client_id }, today.coach);
    const objects = [...first.objects, ...second.objects];
    expect([objects.length, there(objects)]).toEqual([4, objects]);
    expect(await erase(client_id)).toBe('finalized');
    await job();
    expect(there(objects)).toEqual([]);
  });

  type Name = 'client' | 'coach' | 'member';
  type What =
    | 'a photo'
    | 'a photo sent twice'
    | 'a photo that is a reply'
    | 'a reply in words'
    | 'a reply in a voice note'
    | 'a photo reply sent twice';
  it.each<[Name, What, Name]>([
    ['client', 'a photo', 'coach'],
    ['client', 'a photo', 'member'],
    ['client', 'a photo', 'client'],
    ['coach', 'a photo', 'coach'],
    ['coach', 'a photo', 'client'],
    ['member', 'a photo', 'member'],
    ['client', 'a photo sent twice', 'coach'],
    ['client', 'a photo sent twice', 'client'],
    ['coach', 'a photo sent twice', 'coach'],
    ['coach', 'a photo sent twice', 'client'],
    // The deletion takes the message that is answered, so the database refuses the row itself.
    ['client', 'a photo that is a reply', 'coach'],
    ['client', 'a photo that is a reply', 'client'],
    ['client', 'a reply in words', 'coach'],
    ['client', 'a reply in words', 'client'],
    // LO-PAUSED-B-1: my own, never merged.
    ['client', 'a photo sent twice', 'member'],
    ['client', 'a photo that is a reply', 'member'],
    ['client', 'a reply in words', 'member'],
    ['client', 'a reply in a voice note', 'member'],
    ['client', 'a reply in a voice note', 'coach'],
    ['client', 'a reply in a voice note', 'client'],
    ['client', 'a photo reply sent twice', 'coach'],
    ['client', 'a photo reply sent twice', 'client'],
  ])(
    'the account of the %s goes while %s of the %s waits for it: refused as after it, nothing is left',
    async (gone, what, by) => {
      const { coach, member, client } = await team();
      const ids = { coach, member, client: await client() };
      const chat = { coach_id: coach, client_id: ids.client };
      const who =
        by === 'client'
          ? ({ id: ids.client, role: 'student', chat: '/messages' } as const)
          : coachOf(ids[by], ids.client);
      const photos = /words|voice/.test(what) ? [] : [await photo(who)];
      const client_message_id = randomUUID();
      const message = {
        client_message_id,
        ...(photos.length
          ? { photos }
          : /voice/.test(what)
            ? {
                voice: {
                  url: `${(process.env.SUPABASE_URL || 'https://s.test').replace(/\/$/, '')}/storage/v1/object/public/voice-notes/${who.id}/abc.m4a`,
                  duration_sec: 30,
                  size_bytes: 200_000,
                  content_type: 'audio/m4a',
                },
              }
            : { body: 'Words' }),
        ...(/reply/.test(what) && { reply_to_id: (await write(chat, coach)).id }),
      };
      const again = async () => {
        const answer = await call(who, 'POST', who.chat, message);
        return [answer.status, answer.body.error, answer.body.message];
      };
      const tries = /twice/.test(what) ? 2 : 1;
      // Both tries read their file before one of them claims the copy.
      storage.together = tries;
      let sending: Promise<unknown[][]> | undefined;
      const last = async () => {
        sending = Promise.all(Array.from({ length: tries }, again));
        await held(tries);
        return quiet();
      };
      expect(await erase(ids[gone], [], last)).toBe('finalized');
      const answers = await sending;
      const words =
        by === 'client' ? [409, 'NO_COACH_ASSIGNED'] : [404, 'Not Found', 'Client not found'];
      const after = await again();
      expect(after).toEqual(expect.arrayContaining(words));
      expect(answers).toEqual(Array.from({ length: tries }, () => after));
      expect(await db.coachMessage.count({ where: { client_message_id } })).toBe(0);
      expect(await cards([chat])).toEqual([]);
      expect(storage.calls.filter((made) => made.startsWith('copy'))).toEqual([]);
      while ((await job((LINK_DIES + 172_800) * 1000)).completed > 0);
      expect(there(both(photos))).toEqual([]);
    },
  );

  it("a coach is deleted: no card holds a photo of theirs, and everyone else's cards stay as they were", async () => {
    const { coach, member, client } = await team();
    const chats = [await client(), await client()].map((client_id) => ({
      coach_id: coach,
      client_id,
    }));
    const [first, second] = chats;
    const theirs = [await send(first, coach, 2, 'Like this'), await send(second, coach)];
    const kept = [
      await send(first, first.client_id, 2),
      await send(first, member),
      await send(second, second.client_id),
    ];
    const others = [
      await write(first, first.client_id, cardOf('share', { title: 'Squat' })),
      await write(first, coach, cardOf('workout', { title: 'Legs' })),
      await write(second, coach, cardOf('time_offer', { times: [] })),
    ];
    const stay = [...kept, ...others].map((m) => m.id).sort();
    const before = (await cards(chats)).filter((card) => stay.includes(card.message_id));
    const calls: Call[] = [];
    expect(await erase(coach, calls)).toBe('finalized');
    await job();

    const after: CoachMessageCard[] = await cards(chats);
    expect(after.map((card) => card.message_id).sort()).toEqual(stay);
    expect(after).toEqual(before);
    const held = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS "n" FROM "coach_message_cards"
       WHERE strpos("snapshot"::text, ${`${coach}/`}) > 0`;
    expect(held).toEqual([{ n: 0 }]);
    const left = kept.flatMap((m) => m.objects);
    expect(there([...theirs.flatMap((m) => m.objects), ...left])).toEqual(left);
    const emptied = await db.coachMessage.findMany({
      where: { id: { in: theirs.map((m) => m.id) } },
      select: { body: true, sender_id: true, coach_id: true },
    });
    const gone = { body: null, sender_id: null, coach_id: null };
    expect(emptied).toEqual([gone, gone]);
  });

  it('a team member is deleted: the client reads their photo message as an emptied text', async () => {
    const { coach, member, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    await write(chat, member);
    await send(chat, member, 2, 'Like this');
    const mine = await write(chat, chat.client_id, { body: 'Mine' });
    expect(await erase(member)).toBe('finalized');
    const reader = { id: chat.client_id, role: 'student', chat: '/messages' } as const;
    const page = cast<Json[]>((await call(reader, 'GET', '/messages')).body);
    expect(page).toHaveLength(3);
    const [text, photo] = page
      .filter((m) => m.id !== mine.id)
      .map((m) => ({ ...m, id: 'one of two', created_at: 'then' }));
    expect(text).toMatchObject({ body: null, sender_id: null, card: null });
    expect(photo).toEqual(text);
    expect(await cards([chat])).toEqual([]);
  });

  it('a damaged card, and a photo message that was deleted before, stop no deletion and erase nothing', async () => {
    const { coach, client } = await team();
    const [chat, other] = [
      { coach_id: coach, client_id: await client() },
      { coach_id: coach, client_id: await client() },
    ];
    const [good] = (await send(other, coach)).objects.filter((k) => k.endsWith('.sent.jpg'));
    const mine = (await send(other, other.client_id)).objects.find((k) => k.endsWith('.sent.jpg'));
    const photo = { key: good, width: 1, height: 1, size_bytes: 1 };
    const damaged: Prisma.InputJsonObject[] = [
      {},
      { photos: [], words: true },
      { photos: [photo] },
      { photos: [{ ...photo, key: String(mine) }], words: true },
    ];
    for (const snapshot of damaged) await write(chat, coach, cardOf('photo', snapshot));
    // Nobody's: the sender's own account is gone.
    await write(chat, null, cardOf('photo', { photos: [photo], words: true }));
    const old = await send(chat, coach);
    const work = old.objects.map((target) => ({ kind: 'image_object' as const, target }));
    const done = await recordVoiceErasures(db, work, 'author_delete');
    await db.coachMessageCard.delete({ where: { message_id: old.id } });
    await db.coachMessage.update({
      where: { id: old.id },
      data: { body: null, deleted_at: new Date() },
    });
    const completed_at = new Date('2026-12-01T00:00:00Z');
    const where = { id: { in: done.map((row) => row.id) } };
    await db.communityVoiceErasure.updateMany({ where, data: { completed_at } });

    const calls: Call[] = [];
    expect(await erase(chat.client_id, calls)).toBe('finalized');
    expect(calls.filter((c) => c.call === 'communityVoiceErasure.upsert')).toHaveLength(2);
    expect(there([good, String(mine)])).toEqual([good, mine]);
    const rows = await ledger(old.objects);
    expect(rows.map((r) => [r.reason, r.completed_at])).toEqual([
      ['author_delete', completed_at],
      ['author_delete', completed_at],
    ]);
  });

  it.each(['client', 'coach'] as const)(
    'the deletion of a %s fails at its last step: nothing is recorded or erased; the next run does it all',
    async (who) => {
      const { coach, client } = await team();
      const chat = { coach_id: coach, client_id: await client() };
      const sent = [await send(chat, chat.client_id), await send(chat, coach, 2)];
      const objects = sent.flatMap((m) => m.objects);
      const before = await cards([chat]);
      const id = who === 'client' ? chat.client_id : coach;
      const down = async () => {
        throw new Error('Stripe did not answer');
      };
      await expect(erase(id, [], down)).rejects.toThrow('Stripe did not answer');
      expect([await due(objects), there(objects)]).toEqual([[], objects]);
      expect(await cards([chat])).toEqual(before);
      expect(before).toHaveLength(2);

      expect(await erase(id)).toBe('finalized');
      await job();
      const left = who === 'client' ? [] : sent[0].objects;
      expect(there(objects)).toEqual(left);
      expect((await cards([chat])).map((c) => c.message_id)).toEqual(
        left.length ? [sent[0].id] : [],
      );
    },
  );

  it.each([0, 300])(
    'a chat with %i photos of the coach: one read more, two short calls for each object',
    async (n) => {
      const { coach, client } = await team();
      const chat = { coach_id: coach, client_id: await client() };
      const objects: string[] = [];
      for (let i = 0; i < n; i += 3) {
        const photos = [0, 1, 2].map(() => {
          const upload = mintImageKey(coach, randomUUID());
          objects.push(upload, sentImageKey(upload));
          return { key: sentImageKey(upload), width: 800, height: 600, size_bytes: 5 };
        });
        await write(chat, coach, cardOf('photo', { photos, words: false }));
      }
      objects.forEach((key) => files.set(key, JPEG));
      await write(chat, coach);
      const calls: Call[] = [];
      const started = Date.now();
      let inTransaction = 0;
      const last = async () => {
        inTransaction = Date.now() - started;
        return quiet();
      };
      expect(await erase(chat.client_id, calls, last)).toBe('finalized');
      const count = (name: RegExp) => calls.filter((c) => name.test(c.call)).length;
      // The first read is as old as deletion: their voice files. The second reads no other message.
      const reads = calls.filter((c) => c.call === 'coachMessage.findMany');
      expect(reads.map((c) => c.rows)).toEqual([0, n / 3]);
      expect(count(/^communityVoiceErasure\./)).toBe(2 * (2 + 2 * n));
      expect(there(objects)).toEqual([]);
      expect(inTransaction).toBeLessThan(60_000);
    },
    90_000,
  );

  it("the download: a person's own photos by their details, nobody else's, and no key and no link", async () => {
    const { coach, client } = await team();
    const chat = { coach_id: coach, client_id: await client() };
    const people = [chat.client_id, coach];
    const words = [await write(chat, people[0]), await write(chat, people[1])];
    const share = await write(chat, people[0], cardOf('share', { title: 'Squat' }));
    const broken = await write(chat, people[0], cardOf('photo', { photos: [], words: true }));
    const [mine, yours] = [
      await send(chat, people[0], 2, 'Is this deep enough?'),
      await send(chat, people[1]),
    ];
    const exporter = new DataExportService(cast(db));
    const build = cast<(who: string, id: string) => Promise<{ buffer: Buffer }>>(
      Reflect.get(exporter, '_buildArchive'),
    );
    const size = { width: 800, height: 600, size_bytes: JPEG.bytes.length };
    const rows = await db.coachMessage.findMany({ where: chat });
    for (const who of people) {
      const text = (await build.call(exporter, who, randomUUID())).buffer.toString('utf8');
      const got = cast<{ coach_messages: Json[] }>(JSON.parse(text)).coach_messages;
      const own = who === coach ? [words[1], yours] : [words[0], share, broken, mine];
      const photos = new Map([
        [mine.id, [size, size]],
        [yours.id, [size]],
      ]);
      const wanted = rows.map((row) => {
        if (!own.some((m) => m.id === row.id)) {
          const note = expect.stringMatching(/^This message was sent by another party\. /);
          return { id: row.id, sent_at: row.created_at.toISOString(), redacted: true, note };
        }
        // Every column as today, no card, and the photos of a photo message.
        const seen = photos.get(row.id);
        return { ...cast<Json>(JSON.parse(JSON.stringify(row))), ...(seen && { photos: seen }) };
      });
      const byId = (a: Json, b: Json) => (String(a.id) < String(b.id) ? -1 : 1);
      expect([...got].sort(byId)).toEqual(wanted.sort(byId));
      expect(new Set(got.filter((m) => m.redacted).map((m) => m.note)).size).toBe(1);
      expect(text).not.toMatch(/\.jpg|s\.test|community-images/);
    }
    expect(rows).toHaveLength(6);
  });
});
