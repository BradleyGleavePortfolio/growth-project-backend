/** LO review of CHAT-PHOTO-BE-3, attack cases. Never merge. */
import {
  bucket,
  chatPhotoWorld,
  copies,
  files,
  type Json,
  LINK_DIES,
  pause,
  type Person,
  ping,
  push,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import {
  COMMUNITY_IMAGES_BUCKET,
  CommunityImageStore,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { type ChatPhotoInput, ChatPhotosService } from '../../src/messaging/chat-photos';
import { MessagingService } from '../../src/messaging/messaging.service';
import { photoError } from '../../src/messaging/messaging-errors';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Deps = ConstructorParameters<typeof AccountDeletionService>;
type Answer = { status: number; body: Json };
type Hidden = {
  usedBefore: (...a: unknown[]) => Promise<never>;
  assertStillOpen: (...a: unknown[]) => Promise<void>;
};
const list = async (folder: string, { limit, offset }: { limit: number; offset: number }) => {
  const names = [...files.keys()].filter((key) => key.startsWith(`${folder}/`));
  const page = names.slice(offset, offset + limit);
  return { data: page.map((key) => ({ name: key.slice(folder.length + 1) })), error: null };
};
const nothing = { list: async () => ({ data: [], error: null }) };
const stored = cast<Deps[3]>({
  getClient: () => ({
    auth: { admin: { deleteUser: async () => ({ error: null }) } },
    storage: {
      ...supabase.getClient().storage,
      from: (name: string) => (name === COMMUNITY_IMAGES_BUCKET ? { ...bucket, list } : nothing),
    },
  }),
});
const some = (ms: number) => pause(Math.random() * ms);
const tally = (list: string[]) => {
  const seen: Record<string, number> = {};
  for (const one of list) seen[one] = (seen[one] ?? 0) + 1;
  return seen;
};
const says = ({ status, body }: Answer) => `${status} ${body.code ?? body.error ?? 'sent'}`;

(DB_URL ? describe : describe.skip)('LO attack on CHAT-PHOTO-BE-3', () => {
  const { db, H, N, person, coachOf, newChat, call, photo } = chatPhotoWorld(DB_URL);
  const send = (who: Person, photos: ChatPhotoInput[], client_message_id: string) =>
    call(who, 'POST', who.chat, { photos, client_message_id });
  const rows = (client_id: string) => db.coachMessage.count({ where: { client_id } });
  const told = async (client_id: string) => {
    await pause(150);
    return [
      await rows(client_id),
      push.mock.calls.filter(([, p]) => p.threadId === client_id).length,
      ping.mock.calls.filter(([c, e]) => c.clientId === client_id && e === 'new-message').length,
    ];
  };
  const job = async () => {
    const erasures = new VoiceErasureService(
      cast(db),
      new VoiceUploadProvider(stored),
      new CommunityImageStore(stored),
    );
    while ((await erasures.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
  };
  const quiet = async () => ({ canceled: 0, alreadyInactive: 0 });
  const erase = async (userId: string, last: () => Promise<unknown> = quiet) => {
    const config = cast<Deps[2]>({ get: () => undefined });
    const deletion = new AccountDeletionService(
      cast<Deps[0]>(db),
      cast<Deps[1]>({ write: async () => undefined }),
      config,
      stored,
      cast<Deps[4]>({}),
      new AccountDeletionStorageService(config, stored, cast({})),
      cast<Deps[6]>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: last,
      }),
      cast<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    return (await deletion.finalizeUserDeletion(userId, { mode: 'admin' })).outcome;
  };
  const undone = (name: keyof Hidden) => {
    if (name === 'usedBefore') {
      return jest
        .spyOn(cast<Hidden>(ChatPhotosService.prototype), 'usedBefore')
        .mockImplementation(async () => {
          throw photoError(422, 'key_used', 'invalid_image');
        });
    }
    return jest
      .spyOn(cast<Hidden>(MessagingService.prototype), 'assertStillOpen')
      .mockImplementation(async () => undefined);
  };

  /** One press of Send, the phone tries four times. */
  const four = async (rounds: number, late: number, slow: number) => {
    const heard: string[] = [];
    const { id, client, coach, team } = await newChat();
    for (let i = 0; i < rounds; i += 1) {
      const who = [client, coach, team][i % 3];
      const photos = [await photo(who), ...(i % 2 ? [await photo(who)] : [])];
      const key = randomUUID();
      storage.slow = slow;
      const tries = [0, 1, 2, 3].map(async (n) => {
        if (n) await some(late);
        return send(who, photos, key);
      });
      const answers = await Promise.all(tries);
      storage.slow = 0;
      const ids = new Set(answers.map((a) => a.body.id));
      heard.push(
        answers.every((a) => a.status === 201) && ids.size === 1
          ? 'one'
          : answers.map(says).sort().join(', '),
      );
    }
    return { heard: tally(heard), told: await told(id) };
  };
  it('one press, four tries, 60 ms apart at most', async () => {
    const got = await four(60, 60, 20);
    console.log('LO four 60ms', JSON.stringify(got));
    expect(got).toEqual({ heard: { one: 60 }, told: [60, 60, 60] });
  }, 120_000);
  it('one press, four tries, half a second apart, slow storage', async () => {
    const got = await four(45, 500, 120);
    console.log('LO four 500ms', JSON.stringify(got));
    expect(got).toEqual({ heard: { one: 45 }, told: [45, 45, 45] });
  }, 180_000);
  it('UNDONE point 1: some tries hear key_used', async () => {
    const spy = undone('usedBefore');
    const got = await four(60, 60, 20);
    spy.mockRestore();
    console.log('LO four undone', JSON.stringify(got));
    expect(got.heard.one ?? 0).toBeLessThan(60);
    expect(got.told).toEqual([60, 60, 60]);
  }, 120_000);

  /** The line of growth-project-mobile#1243: what the phone does with each answer. */
  it('the phone line: answers lost, storage down at times, the app started again: one message or none, no file left', async () => {
    const { id, client, coach, team } = await newChat();
    const kept: string[] = [];
    const all: string[] = [];
    const ends: string[] = [];
    let saved = 0;
    for (let i = 0; i < 90; i += 1) {
      const who = [client, coach, team][i % 3];
      const key = randomUUID();
      const air: Promise<unknown>[] = [];
      let up: ChatPhotoInput[] | null = null;
      let renewed = false;
      let end = 'gave up';
      storage.slow = 25;
      for (let n = 0; n < 9; n += 1) {
        if (!up || Math.random() < 0.15) {
          up = [await photo(who)];
          all.push(sentImageKey(up[0].key));
        }
        if (Math.random() < 0.25) storage.down = [/^copy/, /^info/, /^read/, /^sign /][n % 4];
        const going = send(who, up, key);
        air.push(going);
        // The first tries lose their answer: the phone gave up on them.
        if (n < 3 && Math.random() < 0.7) {
          await some(90);
          storage.down = null;
          continue;
        }
        const answer = await going;
        storage.down = null;
        const code = String(answer.body.code ?? '');
        if (answer.status === 201) {
          end = '201';
          break;
        }
        if (code.startsWith('messaging.photo.')) up = null;
        if (/key_invalid|key_used|missing/.test(code) && !renewed) renewed = true;
        else if (answer.status !== 503 && answer.status !== 422) {
          end = says(answer);
          break;
        }
      }
      await Promise.all(air);
      storage.slow = 0;
      const mine = await db.coachMessage.findMany({
        where: { client_id: id, client_message_id: key },
        include: { card: true },
      });
      ends.push(`${end}, ${mine.length} saved`);
      saved += mine.length;
      for (const m of mine) {
        const { photos } = cast<{ photos: { key: string }[] }>(m.card?.snapshot);
        kept.push(...photos.map((p) => p.key));
      }
    }
    await job();
    console.log('LO phone line', JSON.stringify(tally(ends)));
    expect(tally(ends)).toEqual({ '201, 1 saved': 90 });
    expect(await told(id)).toEqual([saved, saved, saved]);
    expect(all.filter((k) => files.has(k)).sort()).toEqual([...kept].sort());
  }, 180_000);

  type Pair = { id: string; me: string; other: string };
  const blockRow = (blocker_id: string, blocked_id: string) =>
    db.userBlock.create({ data: { blocker_id, blocked_id } });
  const events: Record<string, (p: Pair) => Promise<unknown>> = {
    'I block': ({ me, other }) => blockRow(me, other),
    'the other blocks': ({ me, other }) => blockRow(other, me),
    moves: ({ id }) => db.user.update({ where: { id }, data: { coach_id: N } }),
    leaves: ({ id }) => db.user.update({ where: { id }, data: { coach_id: null } }),
  };

  const right = async (name: string, by: 'client' | 'coach' | 'team') => {
    const chat = await newChat();
    const who = chat[by];
    const pair = { id: chat.id, me: who.id, other: by === 'client' ? H : chat.id };
    const photos = [await photo(who), await photo(who)];
    const real = CommunityImageStore.prototype.publish;
    const spy = jest
      .spyOn(CommunityImageStore.prototype, 'publish')
      .mockImplementation(async function (this: CommunityImageStore, key: string) {
        await real.call(this, key);
        if (key === photos[1].key) await events[name](pair);
      });
    const answer = await send(who, photos, randomUUID());
    spy.mockRestore();
    const [n, pushes, pings] = await told(chat.id);
    await job();
    const left = copies(photos).filter(Boolean).length;
    return `${says(answer)}, saved ${n}, told ${pushes + pings}, left ${left}`;
  };
  const sides = ['client', 'coach', 'team'] as const;
  it('right after the last copy, before the look: block, move, leave, by each sender', async () => {
    const got: string[] = [];
    for (const name of Object.keys(events)) {
      for (const by of sides) got.push(`${name} / ${by}: ${await right(name, by)}`);
    }
    console.log('LO right before the save\n' + got.join('\n'));
    expect(got.filter((g) => !g.endsWith('saved 0, told 0, left 0'))).toEqual([]);
  }, 60_000);
  it('UNDONE point 2: the same are saved', async () => {
    const spy = undone('assertStillOpen');
    const got: string[] = [];
    for (const name of Object.keys(events)) {
      for (const by of sides) got.push(await right(name, by));
    }
    spy.mockRestore();
    console.log('LO undone 2', JSON.stringify(tally(got)));
    expect(got.filter((g) => g.includes('saved 1')).length).toBe(12);
  }, 60_000);

  it('four tries and a block, a move or a leave at any moment: none is saved after it, none hangs', async () => {
    const heard: string[] = [];
    const wrong: string[] = [];
    const after: number[] = [];
    for (let i = 0; i < 160; i += 1) {
      const chat = await newChat();
      const by = sides[i % 3];
      const who = chat[by];
      const name = Object.keys(events)[i % 4];
      const photos = [await photo(who)];
      const key = randomUUID();
      storage.slow = 15;
      let since = 0;
      const event = some(110).then(async () => {
        await events[name]({ id: chat.id, me: who.id, other: by === 'client' ? H : chat.id });
        since = Date.now();
      });
      let first201 = 0;
      const tries = [0, 1, 2, 3].map(async (n) => {
        if (n) await some(60);
        const answer = await send(who, photos, key);
        if (answer.status === 201 && !first201) first201 = Date.now();
        return answer;
      });
      const answers = await Promise.all(tries);
      await event;
      storage.slow = 0;
      const [n, pushes, pings] = await told(chat.id);
      await job();
      const left = copies(photos).filter(Boolean).length;
      const ok = answers.some((a) => a.status === 201);
      heard.push(...answers.map((a) => `${by === 'client' ? 'client' : 'coach side'} ${says(a)}`));
      if (n !== (ok ? 1 : 0) || pushes !== n || pings !== n || left !== n) {
        wrong.push(`${name}/${by}: ${answers.map(says).join()} n=${n} ${pushes} ${pings} ${left}`);
      }
      if (n && first201 > since) after.push(first201 - since);
    }
    console.log('LO random events', JSON.stringify(tally(heard)));
    console.log('LO answered after the event, ms', JSON.stringify(after.sort((a, b) => a - b)));
    expect(wrong).toEqual([]);
    expect(after.filter((ms) => ms > 40)).toEqual([]);
    expect(heard.filter((h) => / 500 /.test(h))).toEqual([]);
  }, 240_000);

  it.each(['client', 'coach', 'member'] as const)(
    'the %s is deleted while a photo copies: the deletion comes after it and takes all',
    async (gone) => {
      const coach = await person('coach', null);
      const member = await person('coach', coach);
      const team = { head_coach_id: coach, sub_coach_id: member };
      await db.teamSubCoachAssignment.create({ data: team });
      const client = await person('student', coach);
      await db.subCoachAssignment.create({ data: { ...team, client_id: client } });
      const ids = { client, coach, member };
      const who =
        gone === 'client'
          ? coachOf(coach, client)
          : gone === 'coach'
            ? coachOf(coach, client)
            : coachOf(member, client);
      const photos = [await photo(who)];
      const outcomes: string[] = [];
      storage.meanwhile = {
        at: /^copy/,
        run: async () => outcomes.push(await erase(ids[gone])),
      };
      const first = await send(who, photos, randomUUID());
      outcomes.push(await erase(ids[gone]));
      await job();
      const left = copies(photos).filter(Boolean).length;
      const cardsLeft = await db.coachMessageCard.count({ where: { message: { client_id: client } } });
      console.log('LO deletion', gone, says(first), outcomes.join(), left, cardsLeft);
      expect([first.status, outcomes, left]).toEqual([201, ['skipped', 'finalized'], 0]);
      expect(await db.coachMessageCard.count({ where: { card_type: 'photo', message: { client_id: client } } })).toBe(0);
    },
  );

  it.each(['client', 'coach'] as const)(
    'four tries wait for the deletion of the %s: all refused, nothing is left',
    async (gone) => {
      const heard: string[] = [];
      for (const by of ['client', 'coach'] as const) {
        const coach = await person('coach', null);
        const client = await person('student', coach);
        const who =
          by === 'client'
            ? ({ id: client, role: 'student', chat: '/messages' } as const)
            : coachOf(coach, client);
        const photos = [await photo(who)];
        const key = randomUUID();
        let tries: Promise<Answer>[] = [];
        const outcome = await erase(gone === 'client' ? client : coach, async () => {
          tries = [0, 1, 2, 3].map(async (n) => {
            await pause(n * 40);
            return send(who, photos, key);
          });
          await pause(600);
          return quiet();
        });
        const answers = await Promise.all(tries);
        heard.push(...answers.map((a) => `${by}: ${says(a)}`));
        await job();
        expect(outcome).toBe('finalized');
        expect(await db.coachMessage.count({ where: { client_message_id: key } })).toBe(0);
        expect(copies(photos)).toEqual([false]);
        expect(files.has(photos[0].key)).toBe(false);
      }
      console.log('LO waits for deletion of', gone, JSON.stringify(tally(heard)));
      expect(heard.filter((h) => /201|500/.test(h))).toEqual([]);
    },
  );

  it('words as before: no second look, one message for one key, refused after a block', async () => {
    const look = jest.spyOn(cast<Hidden>(MessagingService.prototype), 'assertStillOpen');
    const { id, client, coach } = await newChat();
    const words = (who: Person, client_message_id: string) =>
      call(who, 'POST', who.chat, { body: 'Hello', client_message_id });
    const key = randomUUID();
    const [a, b] = await Promise.all([words(client, key), words(client, key)]);
    expect([a.status, b.status, a.body.id === b.body.id]).toEqual([201, 201, true]);
    expect((await words(coach, randomUUID())).status).toBe(201);
    await blockRow(H, id);
    for (const who of [client, coach]) {
      const { status, body } = await words(who, randomUUID());
      expect([status, body.error]).toEqual([403, 'BLOCKED']);
    }
    expect(look).not.toHaveBeenCalled();
    look.mockRestore();
    expect(await rows(id)).toBe(2);
  });

  it('two people, four tries each, storage slower than a second, six connections', async () => {
    const [one, two] = [await newChat(), await newChat()];
    const tries = await Promise.all(
      [one, two].map(async ({ client }) => {
        const photos = [await photo(client)];
        const key = randomUUID();
        const real = CommunityImageStore.prototype.publish;
        void real;
        storage.slow = 900;
        return Promise.all(
          [0, 1, 2, 3].map(async (n) => {
            await pause(n * 30);
            return send(client, photos, key);
          }),
        );
      }),
    );
    storage.slow = 0;
    const heard = tries.map((t) => t.map(says).join(', '));
    console.log('LO two people', JSON.stringify(heard));
    expect([await rows(one.id), await rows(two.id)]).toEqual([1, 1]);
  }, 60_000);
});
