/**
 * CHAT-PHOTO-BE-2: a saved message keeps its photos, and no copy stays without a message, whatever fails in between.
 * From both reviews of #1394: the race of the LS lens (C1, btest/LS-1394-r1), the attacks A6 and A7 of the LO lens
 * (C2, C3) and the copy whose answer was lost (LS C2). Each case ends with the 10-minute job. Runs in rls-live-tests.
 */
import {
  bucket,
  chatPhotoWorld,
  files,
  LINK_DIES,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import {
  CommunityImageStore,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import {
  type ChatPhotoInput,
  ChatPhotosService,
  photosOfCard,
} from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Write = Parameters<ChatPhotosService['save']>[3];
type Transaction = (run: (tx: unknown) => Promise<unknown>, options: object) => Promise<unknown>;
const signal = () => {
  const bell = { ring: () => undefined as void };
  const rung = new Promise<void>((go) => (bell.ring = go));
  return { rung, ring: () => bell.ring() };
};
const silent = Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' });
const NO_STORAGE = 'messaging.photo.storage_unavailable';

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: a saved message keeps its photos', () => {
  const { db, H, server, newChat, photo } = chatPhotoWorld(DB_URL);

  /** Nothing closes these chats while a photo is saved. */
  const open = async () => undefined;
  /** One try of a send: 'saved', the code of its refusal, or what broke. */
  const save = (
    id: string,
    photos: ChatPhotoInput[],
    key: string = randomUUID(),
    before: () => Promise<void> = async () => undefined,
  ): Promise<string> => {
    const chat = { coach_id: H, client_id: id, sender_id: id, client_message_id: key };
    const write: Write = async (tx, made) => {
      await before();
      return tx.coachMessage.create({ data: { ...chat, ...made } });
    };
    const app = cast<{ get: (t: unknown) => ChatPhotosService }>(server.app);
    return app
      .get(ChatPhotosService)
      .save(id, photos, null, write, open)
      .then(
        () => 'saved',
        (err: Error) =>
          err instanceof HttpException
            ? cast<{ code: string }>(err.getResponse()).code
            : `broke: ${err.message}`,
      );
  };
  /** Runs the job until nothing is due. Then: photos of a message without a file, files without a message. */
  const after = async (id: string) => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    const job = new VoiceErasureService(cast(db), voice, cast(images));
    while ((await job.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
    const where = { client_id: id };
    const saved = await db.coachMessage.findMany({ where, include: { card: true } });
    const shown = saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    return {
      messages: saved.length,
      lost: shown.filter((key) => !files.has(key)),
      left: [...files.keys()].filter((key) => key.startsWith(id) && !shown.includes(key)),
    };
  };
  const away = () => cast<never>(Promise.reject(new Error('database away')));
  /** The database gives no more answer to what is asked after a send. */
  const databaseAway = () => {
    const spies = [
      jest.spyOn(db.coachMessageCard, 'count').mockImplementation(away),
      jest.spyOn(db.communityVoiceErasure, 'updateMany').mockImplementation(away),
    ];
    return () => spies.forEach((spy) => spy.mockRestore());
  };

  // A phone tries again before the first answer. The first try loses storage at its second photo and takes its first
  // copy back; the second waited for the row and copies that photo again before the check that it is gone.
  it('two sends under one key: the first fails at its second photo while the second waits', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const [first, second] = photos.map((p) => p.key);
    const { copy, info, remove } = bucket;
    const [removed, again] = [signal(), signal()];
    const seen = { first: 0, second: 0, gone: false };
    bucket.copy = async (from, to) => {
      if (from === second && (seen.second += 1) === 1) return { data: null, error: silent };
      if (from !== first || (seen.first += 1) === 1) return copy(from, to);
      await removed.rung;
      const answer = await copy(from, to);
      again.ring();
      return answer;
    };
    bucket.remove = async (keys) => {
      const answer = await remove(keys);
      if (keys.includes(sentImageKey(first))) {
        seen.gone = true;
        removed.ring();
      }
      return answer;
    };
    bucket.info = async (key) => {
      const late = new Promise<void>((go) => setTimeout(go, 2_000));
      if (seen.gone && key === sentImageKey(first)) await Promise.race([again.rung, late]);
      return info(key);
    };
    storage.together = 2;
    const key = randomUUID();
    try {
      await Promise.all([save(id, photos, key), save(id, photos, key)]);
    } finally {
      Object.assign(bucket, { copy, info, remove });
    }
    // None saved is right too: the phone uploads anew under the same key.
    expect(await after(id)).toMatchObject({ lost: [], left: [] });
  });

  it('a try that passed every check is not robbed by another one that fails', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const [one, two] = photos.map((p) => p.key);
    const [key, ready, gate] = [randomUUID(), signal(), signal()];
    const slow = save(id, photos, key, () => (ready.ring(), gate.rung));
    await ready.rung;
    storage.down = new RegExp(`^copy ${two}`);
    const between = async () => {
      const run = async () => {
        storage.down = null;
        gate.ring();
        await slow;
      };
      storage.meanwhile = { at: new RegExp(`^info ${sentImageKey(one)}`), run };
    };
    storage.meanwhile = { at: new RegExp(`^remove .*${sentImageKey(one)}`), run: between };
    const fast = await save(id, photos, key);
    Object.assign(storage, { down: null, meanwhile: null });
    gate.ring();
    const answers = [fast, await slow];
    expect(await after(id)).toEqual({ messages: 1, lost: [], left: [] });
    expect(answers).toEqual(['messaging.photo.key_used', 'saved']);
  });

  it('the server stops between the copy and the commit: the copy goes', async () => {
    const { id, client } = await newChat();
    const prisma = cast<{ $transaction: Transaction }>(db);
    const real = prisma.$transaction.bind(db);
    const stopped = () => Promise.reject(new Error('stopped'));
    jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((run, options) => real((tx) => run(tx).then(stopped), options));
    const photos = [await photo(client)];
    const back = databaseAway();
    await save(id, photos).finally(back);
    expect(await after(id)).toEqual({ messages: 0, lost: [], left: [] });
  });

  it('storage makes a copy and its answer is lost: the copy goes', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const { copy } = bucket;
    bucket.copy = async (from, to) => {
      const answer = await copy(from, to);
      return from === photos[1].key ? { data: null, error: silent } : answer;
    };
    const answer = await save(id, photos).finally(() => (bucket.copy = copy));
    expect([answer, await after(id)]).toEqual([NO_STORAGE, { messages: 0, lost: [], left: [] }]);
  });

  it('no claim, no copy: a ledger that does not answer lets nothing through', async () => {
    const { id, client } = await newChat();
    jest.spyOn(db.communityVoiceErasure, 'createMany').mockImplementationOnce(away);
    expect(await save(id, [await photo(client)])).toBe('broke: database away');
    expect(await after(id)).toEqual({ messages: 0, lost: [], left: [] });
  });

  it('a refusal stays what it is when the clean-up after it fails, and the job cleans up', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    storage.down = new RegExp(`^copy ${photos[1].key}`);
    const back = databaseAway();
    const answer = await save(id, photos).finally(back);
    storage.down = null;
    expect([answer, await after(id)]).toEqual([NO_STORAGE, { messages: 0, lost: [], left: [] }]);
  });
});
