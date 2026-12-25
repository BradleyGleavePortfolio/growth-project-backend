/** LO lens: how often the second of two sends at the same moment hears key_used in place of its own message. Throwaway. */
import { chatPhotoWorld, storage } from '../utils/chat-photo-world';
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { ChatPhotosService } from '../../src/messaging/chat-photos';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Write = Parameters<ChatPhotosService['save']>[3];

(DB_URL ? describe : describe.skip)('LO: the two cases of the suites, many times', () => {
  const { db, H, server, newChat, photo, call } = chatPhotoWorld(DB_URL);
  it('F1 chat-photos-rls "one upload saved twice at the same moment, one key: true", 200 times', async () => {
    const service = cast<{ get: (t: unknown) => ChatPhotosService }>(server.app).get(ChatPhotosService);
    const { id, client } = await newChat();
    const heard: Record<string, number> = {};
    for (let i = 0; i < 200; i += 1) {
      const photos = [await photo(client)];
      const row = { coach_id: H, client_id: id, sender_id: id, client_message_id: randomUUID() };
      const write: Write = (tx, made) => tx.coachMessage.create({ data: { ...row, ...made } });
      storage.together = 2;
      const ends = await Promise.allSettled([service.save(id, photos, null, write), service.save(id, photos, null, write)]);
      storage.together = 0;
      const k = ends
        .map((e) => (e.status === 'fulfilled' ? 'saved' : e.reason instanceof HttpException ? cast<{ code: string }>(e.reason.getResponse()).code : String(e.reason.code)))
        .sort()
        .join(' + ');
      heard[k] = (heard[k] ?? 0) + 1;
    }
    console.log(`F1 ${JSON.stringify(heard)}`);
    expect(heard).toEqual({ 'P2002 + saved': 200 });
  }, 60_000);
  it('F2 chat-photo-messages-rls "one upload sent twice at the same moment, one key: true", 200 times', async () => {
    const { client } = await newChat();
    const heard: Record<string, number> = {};
    for (let i = 0; i < 200; i += 1) {
      const send = { photos: [await photo(client)], client_message_id: randomUUID() };
      storage.together = 2;
      const both = await Promise.all([call(client, 'POST', '/messages', send), call(client, 'POST', '/messages', send)]);
      storage.together = 0;
      const k = both.map((a) => `${a.status} ${String(a.body.code ?? '')}`.trim()).sort().join(' + ');
      heard[k] = (heard[k] ?? 0) + 1;
    }
    console.log(`F2 ${JSON.stringify(heard)}`);
    expect(heard).toEqual({ '201 + 201': 200 });
  }, 60_000);
});
