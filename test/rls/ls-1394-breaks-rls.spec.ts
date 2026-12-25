// @ts-nocheck
/** LS seat, round 1 of #1394: each line below is broken once, and the suite of the change must turn red. Never merge. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const PHOTOS = 'src/messaging/chat-photos.ts';
const STORE = 'src/community/images/community-image-store.ts';
const SERVICE = 'src/messaging/messaging.service.ts';
const CLIENT = 'src/messaging/client-messaging.controller.ts';
const breaks = [
  ['M1 a meal key is taken for a chat key', STORE, "return keyProof(key, ownerId, nowMs, 'chat1');", "return keyProof(key, ownerId, nowMs, 'chat1') || keyProof(key, ownerId, nowMs, 'meal1');"],
  ['M2 the batch signs a key of another folder', STORE, 'files.filter((f) => this.isStoreKey(f.key, f.ownerId))', 'files.filter((f) => this.isStoreKey(f.key))'],
  ['M3 the ledger is asked for the upload only', PHOTOS, 'keys.flatMap((k) => [k, sentImageKey(k)])', 'keys.flatMap((k) => [k])'],
  ['M4 only an open erasure counts as used', PHOTOS, "const where = { kind: 'image_object', target };", "const where = { kind: 'image_object', target, completed_at: null };"],
  ['M5 the files are copied before the row is written', PHOTOS, 'const row = (made.row = await create(tx, { body, card }));\n          for (const { key } of photos) {\n            await this.publish(key, senderId);\n            made.copies.push({ kind: \'image_object\', target: sentImageKey(key) });\n          }', 'for (const { key } of photos) {\n            await this.publish(key, senderId);\n            made.copies.push({ kind: \'image_object\', target: sentImageKey(key) });\n          }\n          const row = (made.row = await create(tx, { body, card }));'],
  ['M6 a copy counts as mine before it is made', PHOTOS, "await this.publish(key, senderId);\n            made.copies.push({ kind: 'image_object', target: sentImageKey(key) });", "made.copies.push({ kind: 'image_object', target: sentImageKey(key) });\n            await this.publish(key, senderId);"],
  ['M7 a lost answer of the commit erases the files of a saved message', PHOTOS, 'if (made.row && (await this.prisma.coachMessageCard.count({ where: { message_id } }))) {', 'if (made.row && !message_id) {'],
  ['M8 the copies of a failed send stay', PHOTOS, "await this.erase(await recordVoiceErasures(this.prisma, made.copies, 'author_delete'));", ''],
  ['M9 a link without its erasure row', PHOTOS, "await recordVoiceErasures(this.prisma, upload, 'upload_expiry', sweep_at);", 'void upload; void sweep_at;'],
  ['M10 a link across a block', SERVICE, 'await assertPairOpen(this.prisma, actorId, otherPartyId);\n    return this.photos', 'void otherPartyId;\n    return this.photos'],
  ['M11 a team member uses the route of a client', SERVICE, "if (actorSide === 'client') await this.assertClientOfCoach(thread.coachId, actorId);\n    await assertPairOpen", 'void actorSide;\n    await assertPairOpen'],
  ['M12 the stored key stands in for a link that failed', PHOTOS, 'url: urls.get(key) ?? null', 'url: urls.get(key) ?? key'],
  ['M13 a refused file stays', PHOTOS, 'await this.store.removeObjects([key]);\n    throw refused(result);', 'throw refused(result);'],
  ['M14 an upload counts as a sent copy', PHOTOS, "isImageStoreKey(p.key, senderId) && p.key.endsWith('.sent.jpg')", 'isImageStoreKey(p.key, senderId)'],
  ['M15 300 links a minute', CLIENT, "@Throttle({ default: { ttl: 60000, limit: 30 } })\n  @Post('photos/upload-url')", "@Throttle({ default: { ttl: 60000, limit: 300 } })\n  @Post('photos/upload-url')"],
  ['M16 the log line holds the key again', 'src/community/voice/voice-upload.provider.ts', 'voice signed-download failed: ${(err as Error).message}', 'voice signed-download failed: key=${storageKey}: ${(err as Error).message}'],
];
const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('LS #1394 breaks', () => {
  it.each(breaks)('%s: a test turns red', (name, file, from, to) => {
    const was = readFileSync(file, 'utf8');
    expect([name, was.split(from).length]).toEqual([name, 2]);
    writeFileSync(file, was.replace(from, () => to));
    let out = '';
    try {
      const run = spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', 'test/rls/chat-photos-rls.spec.ts', '--runInBand', '--testTimeout=60000'], { encoding: 'utf8', env: process.env, timeout: 170_000 });
      out = `${run.stdout}${run.stderr}`;
    } finally {
      writeFileSync(file, was);
    }
    const red = [...new Set(out.split('\n').filter((l) => l.includes('\u25cf')).map((l) => l.split('\u203a').pop().trim().slice(0, 90)))];
    const totals = out.split('\n').find((l) => l.startsWith('Tests:')) ?? 'no totals';
    console.log(`${name} -> ${totals} | ${/error TS\d+/.exec(out)?.[0] ?? 'types ok'} | ${red.slice(0, 4).join(' ; ')}`);
    expect(totals).toMatch(/\d+ failed/);
    expect(out).not.toMatch(/error TS\d+/);
  }, 200_000);
});
