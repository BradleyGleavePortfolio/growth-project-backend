/** LO lens, round 1: one break at a time, the builder's own suite must turn red. Throwaway. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(240_000);
const PHOTOS = 'src/messaging/chat-photos.ts';
const STORE = 'src/community/images/community-image-store.ts';
const SERVICE = 'src/messaging/messaging.service.ts';
const COACH = 'src/messaging/coach-messaging.controller.ts';
const GUARD = 'src/checkout/dunning-v2/dunning-lockout.guard.ts';
const VOICE = 'src/community/voice/voice-upload.provider.ts';
const LIVE = ['jest.rls.config.js', 'test/rls/chat-photos-rls.spec.ts'];
const TABLE = ['jest.config.js', 'test/dunning-v2-lockout-allowlist-route-table.spec.ts'];

const run = ([config, spec]: string[]) => {
  const args = ['jest', '--config', config, spec, '--runInBand', '--testTimeout=60000', '--silent'];
  const { status, stderr, stdout } = spawnSync('npx', args, { encoding: 'utf8' });
  const red = [...new Set(`${stderr}${stdout}`.match(/● .+/g) ?? [])].map((l) => l.slice(0, 150));
  const total = `${stderr}${stdout}`.match(/Tests: .+/)?.[0] ?? 'no count';
  return { status, red, total };
};

const BREAKS: Array<[string, string, string, string, string[]?]> = [
  ['a block does not stop a link', SERVICE, '    await assertPairOpen(this.prisma, actorId, otherPartyId);\n    return this.photos', '    return this.photos'],
  ['a coach gets a link on the client route', SERVICE, "if (actorSide === 'client') await this.assertClientOfCoach(thread.coachId, actorId);", 'void actorSide;'],
  ['a chat key is a meal key', STORE, "randomUUID(), Date.now(), 'chat1')", "randomUUID(), Date.now(), 'meal1')"],
  ['only the ledger row of the upload counts', PHOTOS, 'keys.flatMap((k) => [k, sentImageKey(k)])', 'keys'],
  ['a copy in storage is not asked for', PHOTOS, "if (state !== 'missing') throw", "if (state === 'unavailable') throw"],
  ['copies first, then the row', PHOTOS, 'const row = (made.row = await create(tx, { body, card }));\n          for (const { key } of photos) {\n            await this.publish(key, senderId);\n            made.copies.push({ kind: \'image_object\', target: sentImageKey(key) });\n          }', 'for (const { key } of photos) {\n            await this.publish(key, senderId);\n            made.copies.push({ kind: \'image_object\', target: sentImageKey(key) });\n          }\n          const row = (made.row = await create(tx, { body, card }));'],
  ['a failed send erases copies it did not make', PHOTOS, "recordVoiceErasures(this.prisma, made.copies, 'author_delete')", "recordVoiceErasures(this.prisma, photos.flatMap((p) => imageErasureTargets(sentImageKey(p.key))), 'author_delete')"],
  ['a lost commit answer takes the photos', PHOTOS, 'if (made.row && (await', 'if (!made.row && (await'],
  ['a refused file stays', PHOTOS, '    await this.store.removeObjects([key]);\n', ''],
  ['the sweep of an upload is not recorded', PHOTOS, "    await recordVoiceErasures(this.prisma, upload, 'upload_expiry', sweep_at);\n", '    void [upload, sweep_at];\n'],
  ['the sweep is due at once', PHOTOS, "'upload_expiry', sweep_at)", "'upload_expiry', new Date(sweep_at.getTime() - 7_200_000))"],
  ['the upload itself is shown', PHOTOS, "isImageStoreKey(p.key, senderId) && p.key.endsWith('.sent.jpg')", 'isImageStoreKey(p.key, senderId)'],
  ['a file of another folder is shown', PHOTOS, 'isImageStoreKey(p.key, senderId) &&', 'isImageStoreKey(p.key) &&'],
  ['links say 10 minutes', PHOTOS, 'IMAGE_READ_TTL_SEC * 1000', '600 * 1000'],
  ['links live an hour', STORE, 'createSignedUrls(keys, IMAGE_READ_TTL_SEC)', 'createSignedUrls(keys, 3600)'],
  ['the store signs any key', STORE, 'files.filter((f) => this.isStoreKey(f.key, f.ownerId))', 'files'],
  ['five seconds for a send', PHOTOS, '{ timeout: 15_000 }', '{ timeout: 5_000 }'],
  ['one key twice in one send', PHOTOS, 'new Set(keys).size < keys.length || ', ''],
  ['the coach side counts in the general bucket', COACH, "@Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })\n  @Post('clients/:client_id/messages/photos/upload-url')", "@Throttle({ default: { ttl: 60_000, limit: 30 } })\n  @Post('clients/:client_id/messages/photos/upload-url')"],
  ['a key stands in a log line', VOICE, 'voice signed-download failed: ${', 'voice signed-download failed: ${storageKey} ${'],
  ['a client whose payment failed loses the link', GUARD, "  ['POST', 'messages/photos/upload-url'], // ClientMessagingController.photoUploadUrl\n", '', TABLE],
];

(process.env.TEST_DATABASE_URL ? describe : describe.skip)('LO breaks', () => {
  it.each([['the live suite', LIVE], ['the route table', TABLE]])('nothing broken: %s is green', (_n, spec) => {
    const { status, red, total } = run(spec);
    console.log(`WHOLE ${_n}: exit ${status} ${total} ${red.join(' | ')}`);
    expect(status).toBe(0);
  });
  it.each(BREAKS)('%s', (name, file, from, to, spec = LIVE) => {
    const whole = readFileSync(file, 'utf8');
    expect(whole.split(from).length).toBe(2);
    writeFileSync(file, whole.replace(from, () => to));
    try {
      const { status, red, total } = run(spec);
      console.log(`BREAK ${name}: exit ${status} ${total} ${red.slice(0, 4).join(' | ')}`);
      expect(status).not.toBe(0);
      expect(red.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, whole);
    }
  });
});
