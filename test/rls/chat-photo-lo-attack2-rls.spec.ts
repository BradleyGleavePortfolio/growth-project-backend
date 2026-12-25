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

  type Pair = { id: string; me: string; other: string };
  const blockRow = (blocker_id: string, blocked_id: string) =>
    db.userBlock.create({ data: { blocker_id, blocked_id } });
  const events: Record<string, (p: Pair) => Promise<unknown>> = {
    'I block': ({ me, other }) => blockRow(me, other),
    'the other blocks': ({ me, other }) => blockRow(other, me),
    moves: ({ id }) => db.user.update({ where: { id }, data: { coach_id: N } }),
    leaves: ({ id }) => db.user.update({ where: { id }, data: { coach_id: null } }),
  };

  const sides = ['client', 'coach', 'team'] as const;
  it.each(['', '1'])('LO_FIX=%s: four tries and a block, a move or a leave at any moment: none is saved after it, none hangs', async (fix) => {
    process.env.LO_FIX = fix;
    const heard: string[] = [];
    const wrong: string[] = [];
    const after: number[] = [];
    for (let i = 0; i < 60; i += 1) {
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
    console.log('LO random events fix=' + fix, JSON.stringify(tally(heard)));
    console.log('LO answered after the event, ms', JSON.stringify(after.sort((a, b) => a - b)));
    expect(wrong).toEqual([]);
    expect(after.filter((ms) => ms > 40)).toEqual([]);
    expect(heard.filter((h) => / 500 /.test(h))).toEqual([]);
  }, 240_000);

  it.each([['client', ''], ['coach', ''], ['client', '1'], ['coach', '1']] as const)(
    'four tries wait for the deletion of the %s, LO_FIX=%s: all refused, nothing is left',
    async (gone, fix) => {
      process.env.LO_FIX = fix;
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
      console.log('LO waits for deletion of', gone, 'fix=' + fix, JSON.stringify(tally(heard)));
      expect(heard.filter((h) => /201|500/.test(h))).toEqual([]);
    },
  );


  it.each(['', '1'])('LO_FIX=%s: the client moves while the first try copies; the phone hears only the second', async (fix) => {
    process.env.LO_FIX = fix;
    const { id, client } = await newChat();
    const key = randomUUID();
    const photos = [await photo(client)];
    let second: Promise<Answer> | undefined;
    storage.meanwhile = {
      at: /^copy/,
      run: async () => {
        second = send(client, photos, key);
        await pause(150);
        await events.moves({ id, me: client.id, other: H });
      },
    };
    const first = await send(client, photos, key);
    const t = Date.now();
    const heard = await second;
    const waited = Date.now() - t;
    let then = 'nothing more goes out';
    // growth-project-mobile#1243, NEW_LINKS: at once, without a tap.
    if (heard?.body.code === 'messaging.photo.key_used') {
      then = says(await send(client, [await photo(client)], key));
    }
    const at = await db.coachMessage.findMany({ where: { client_id: id }, select: { coach_id: true } });
    const where = at.map((m) => (m.coach_id === N ? 'the new coach' : 'the old coach')).join() || 'nobody';
    console.log('LO move walk fix=' + fix, says(first), '|', heard && says(heard), 'after', waited, 'ms |', then, '| read by', where);
    expect(first.status).toBe(404);
  });

  it('a voice note as before: no second look, sent, and refused after a block', async () => {
    const look = jest.spyOn(cast<Hidden>(MessagingService.prototype), 'assertStillOpen');
    const { id, client, coach } = await newChat();
    const note = (who: Person) =>
      call(who, 'POST', who.chat, {
        voice: {
          url: `https://s.test/storage/v1/object/public/${process.env.SUPABASE_VOICE_BUCKET ?? 'voice-messages'}/${who.id}/a.m4a`,
          duration_sec: 5,
          size_bytes: 1000,
          content_type: 'audio/m4a',
        },
      });
    const sent = [await note(client), await note(coach)];
    console.log('LO voice', sent.map(says).join());
    expect(sent.map((a) => a.status)).toEqual([201, 201]);
    await blockRow(H, id);
    const after = [await note(client), await note(coach)];
    expect(after.map(says)).toEqual(['403 BLOCKED', '403 BLOCKED']);
    expect(look).not.toHaveBeenCalled();
    look.mockRestore();
    expect(await rows(id)).toBe(2);
  });
});
