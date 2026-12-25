// @ts-nocheck
/**
 * LS seat, round 1 of #1394: two sends of the same uploads under one message key. The first loses storage at its second
 * photo and takes its first copy back; the second, which waited for the row, copies that photo again in between.
 * Then the message lives and the 10-minute job erases its photo.
 */
import { copies, files, JPEG, LINK_DIES, storage, supabase, bucket, chatPhotoWorld } from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { CommunityImageStore, sentImageKey } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { ChatPhotosService, photosOfCard } from '../../src/messaging/chat-photos';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const wait = (ms) => new Promise((go) => setTimeout(go, ms));
const silent = () => ({ data: null, error: Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' }) });
const signal = () => {
  let ring;
  const rung = new Promise((go) => (ring = go));
  return { ring, rung };
};

(DB_URL ? describe : describe.skip)('LS #1394: a saved message keeps its photos', () => {
  const { db, H, server, newChat, photo } = chatPhotoWorld(DB_URL);
  const save = (who, photos, client_message_id) => {
    const chat = { coach_id: H, client_id: who.id, sender_id: who.id, client_message_id };
    const write = (tx, made) => tx.coachMessage.create({ data: { ...chat, ...made } });
    return server.app.get(ChatPhotosService).save(who.id, photos, null, write).then(
      () => 'saved',
      (err) => (err instanceof HttpException ? err.getResponse().code : (err.code ?? err.message)),
    );
  };
  const job = async () => {
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map((s) => new s(supabase));
    const erasures = new VoiceErasureService(db, voice, images);
    for (let day = 2; day < 6; day += 1) {
      while ((await erasures.retryDue(new Date(LINK_DIES * 1000 + day * 86_400_000))).completed > 0);
    }
  };
  /** Of the messages of this client: how many, and how many of their photos have no file. */
  const state = async (client_id) => {
    const saved = await db.coachMessage.findMany({ where: { client_id }, include: { card: true } });
    const keys = saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    return { messages: saved.length, photos_without_a_file: keys.filter((k) => !files.has(k)).length };
  };

  it('two sends under one key, the first fails at its second photo while the second waits', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const [first, second] = photos.map((p) => p.key);
    const real = { copy: bucket.copy, info: bucket.info, remove: bucket.remove };
    const [removed, again] = [signal(), signal()];
    let copiesOfFirst = 0;
    let copiesOfSecond = 0;
    let gone = false;
    bucket.copy = async (from, to) => {
      if (from === second && (copiesOfSecond += 1) === 1) return silent();
      if (from !== first || (copiesOfFirst += 1) === 1) return real.copy(from, to);
      await removed.rung;
      const answer = await real.copy(from, to);
      again.ring();
      return answer;
    };
    bucket.remove = async (keys) => {
      const answer = await real.remove(keys);
      if (!gone && keys.includes(sentImageKey(first))) {
        gone = true;
        removed.ring();
      }
      return answer;
    };
    bucket.info = async (key) => {
      if (gone && key === sentImageKey(first)) await Promise.race([again.rung, wait(5_000)]);
      return real.info(key);
    };
    storage.together = 2;
    const key = randomUUID();
    const answers = await Promise.all([save(client, photos, key), save(client, photos, key)]).finally(() => Object.assign(bucket, real));
    const before = await state(id);
    await job();
    console.log(`R1 ${JSON.stringify({ answers: answers.sort(), before, after: await state(id), copies: copies(photos) })}`);
    expect((await state(id)).photos_without_a_file).toBe(0);
  });

  it('two hundred rounds with random pauses and faults', async () => {
    const names = ['info', 'copy', 'remove', 'createSignedUrl'];
    const real = Object.fromEntries(names.map((n) => [n, bucket[n]]));
    const tally = {};
    let lost = 0;
    try {
      for (let round = 0; round < 200; round += 1) {
        const { id, client } = await newChat();
        const photos = [await photo(client), await photo(client), await photo(client)];
        const key = randomUUID();
        for (const n of names) {
          bucket[n] = async (...args) => {
            await wait(Math.random() * 12);
            if (n === 'copy' && Math.random() < 0.2) return silent();
            const answer = await real[n](...args);
            await wait(Math.random() * 6);
            return answer;
          };
        }
        const send = async () => {
          await wait(Math.random() * 15);
          return save(client, photos, round % 2 ? key : randomUUID());
        };
        const answers = await Promise.all([send(), send()]);
        Object.assign(bucket, real);
        if (round % 10 === 9) await job();
        for (const a of answers) tally[a] = (tally[a] ?? 0) + 1;
        const { messages } = await state(id);
        expect(messages).toBe(answers.filter((a) => a === 'saved').length);
      }
    } finally {
      Object.assign(bucket, real);
    }
    await job();
    const saved = await db.coachMessage.findMany({ where: { coach_id: H, card: { card_type: 'photo' } }, include: { card: true } });
    for (const m of saved) if (photosOfCard(m.card, m.sender_id).some((p) => !files.has(p.key))) lost += 1;
    const living = new Set(saved.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key)));
    const left = [...files.keys()].filter((k) => k.endsWith('.sent.jpg') && !living.has(k)).length;
    console.log(`R2 ${JSON.stringify({ tally, saved: saved.length, messages_without_a_photo: lost, copies_of_nobody: left })}`);
    expect([lost, left]).toEqual([0, 0]);
  }, 300_000);
});
