/**
 * LS lens, round 1 of #1394 (C1): two sends of the same uploads under one message key, as a phone makes them when it
 * tries again before the first answer. The first loses storage at its second photo and takes its first copy back. The
 * second waited for the row; it copies that photo again after the remove and before the check that it is gone, so the
 * erasure stays open and the 10-minute job erases the photo of a message that lives. Red until the send asks the
 * erasure ledger once more after its copies, inside the transaction. Runs in rls-live-tests.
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
import {
  CommunityImageStore,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { ChatPhotosService, photosOfCard } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Write = Parameters<ChatPhotosService['save']>[3];
const signal = () => {
  const bell = { ring: () => undefined as void };
  const rung = new Promise<void>((go) => (bell.ring = go));
  return { rung, ring: () => bell.ring() };
};

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: a saved message keeps its photos', () => {
  const { db, H, server, newChat, photo } = chatPhotoWorld(DB_URL);

  it('two sends under one key: the first fails at its second photo while the second waits', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const [first, second] = photos.map((p) => p.key);
    const { copy, info, remove } = bucket;
    const [removed, again] = [signal(), signal()];
    const seen = { first: 0, second: 0, gone: false };
    const silent = Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' });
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
      const late = new Promise<void>((go) => setTimeout(go, 5_000));
      if (seen.gone && key === sentImageKey(first)) await Promise.race([again.rung, late]);
      return info(key);
    };
    storage.together = 2;
    const chat = { coach_id: H, client_id: id, sender_id: id, client_message_id: randomUUID() };
    const write: Write = (tx, made) => tx.coachMessage.create({ data: { ...chat, ...made } });
    const service = cast<{ get: (t: unknown) => ChatPhotosService }>(server.app).get(
      ChatPhotosService,
    );
    const send = () => service.save(id, photos, null, write);
    try {
      await Promise.allSettled([send(), send()]);
    } finally {
      Object.assign(bucket, { copy, info, remove });
    }
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    const job = new VoiceErasureService(cast(db), voice, cast(images));
    while ((await job.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
    const saved = await db.coachMessage.findMany({
      where: { client_id: id },
      include: { card: true },
    });
    const shown = saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    // A message that was saved has a file for every photo; none saved is right too.
    expect(shown.filter((key) => !files.has(key))).toEqual([]);
  });
});
