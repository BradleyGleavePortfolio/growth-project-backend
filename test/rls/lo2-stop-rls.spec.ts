/** LO lens: a server that stops, or loses the answer of the commit, at any moment of two overlapping tries. Throwaway. */
import { bucket, chatPhotoWorld, files, LINK_DIES, supabase } from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { CommunityImageStore } from '../../src/community/images/community-image-store';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { type ChatPhotoInput, photosOfCard } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Transaction = (run: (tx: unknown) => Promise<unknown>, options: object) => Promise<unknown>;
const wait = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));
const real = { ...bucket };

(DB_URL ? describe : describe.skip)('LO: the server stops', () => {
  const { db, newChat, call, photo } = chatPhotoWorld(DB_URL);
  it('S1 200 rounds: no saved photo is lost, no copy stays, one message at most', async () => {
    const prisma = cast<{ $transaction: Transaction }>(db);
    const commit = prisma.$transaction.bind(db);
    const ends: Record<string, number> = {};
    const note = (k: string) => (ends[k] = (ends[k] ?? 0) + 1);
    const stopped = () => Promise.reject(new Error('stopped'));
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(async (run, options) => {
      const dice = Math.random();
      if (dice < 0.3) return note('stop before the commit'), commit((tx) => run(tx).then(stopped), options);
      if (dice < 0.5) return note('answer of the commit lost'), commit(run, options).then(stopped);
      if (dice < 0.6) return note('stop in the copies'), commit((tx) => Promise.race([run(tx), wait(8).then(stopped)]), options);
      return commit(run, options);
    });
    const away = jest.spyOn(db.coachMessageCard, 'count');
    const wrong: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const { id, client } = await newChat();
      const photos: ChatPhotoInput[] = [];
      while (photos.length < 1 + (i % 3)) photos.push(await photo(client));
      Object.assign(bucket, {
        copy: async (a: string, b: string) => (await wait(Math.random() * 8), real.copy(a, b)),
        info: async (k: string) => (await wait(Math.random() * 4), real.info(k)),
      });
      if (i % 4 === 0) away.mockImplementationOnce(() => cast<never>(Promise.reject(new Error('away'))));
      const client_message_id = randomUUID();
      const one = async (late: number) => {
        await wait(Math.random() * late);
        const a = await call(client, 'POST', '/messages', { photos, client_message_id });
        note(`${a.status} ${String(a.body.code ?? '').split('.').pop()}`);
        return a;
      };
      const answers = await Promise.all([one(0), one(25), one(25)]);
      const kept = await db.coachMessage.findMany({ where: { client_id: id } });
      if (kept.length > 1) wrong.push(`${kept.length} messages`);
      if (answers.some((a) => a.status === 201 && a.body.id !== kept[0]?.id)) wrong.push('201 without a message');
    }
    spy.mockRestore();
    away.mockRestore();
    Object.assign(bucket, real);
    await wait(100);
    const job = new VoiceErasureService(
      cast(db),
      new VoiceUploadProvider(cast(supabase)),
      cast(new CommunityImageStore(cast(supabase))),
    );
    while ((await job.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
    const rows = await db.coachMessage.findMany({ include: { card: true } });
    const shown = rows.flatMap((m) => photosOfCard(m.card, m.sender_id).map((p) => p.key));
    const lost = shown.filter((k) => !files.has(k)).length;
    const left = [...files.keys()].filter((k) => !shown.includes(k)).length;
    console.log(`S1 ${JSON.stringify({ ends, messages: rows.length, photos: shown.length, lost, left, wrong })}`);
    expect([lost, left, wrong]).toEqual([0, 0, []]);
  }, 900_000);
});
