/** Review cases for PROFILE-PICTURE-BE: two taps, a replay, a late job, a scrubbed account, a borrowed key. */
import { chatPhotoWorld, files, JPEG, LINK_DIES, supabase } from '../utils/chat-photo-world';
import type { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { CommunityImageStore } from '../../src/community/images/community-image-store';
import { PHOTO_CHECK_RULES } from '../../src/community/images/community-photo-check';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { ProfilePictureService } from '../../src/profile-picture/profile-picture.service';
import { GdprScrubService } from '../../src/users/gdpr-scrub.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('LS 1557', () => {
  const { db, H, N, person } = chatPhotoWorld(DB_URL);
  let during: (() => Promise<unknown>) | null = null;
  const check = jest.fn(async () => {
    const run = during;
    during = null;
    await run?.();
    const all = Object.keys(PHOTO_CHECK_RULES).map((c) => [c, 0]);
    return { results: [{ categories: {}, category_scores: Object.fromEntries(all) }] };
  });
  const store = new CommunityImageStore(cast(supabase));
  const pictures = new ProfilePictureService(
    cast(db),
    store,
    cast<AiEgressService>({ openAiModerationCreate: check }),
  );
  beforeEach(() => {
    process.env.PHOTO_CHECK_OPENAI_API_KEY = 'made-up';
    check.mockClear();
  });
  afterAll(() => void delete process.env.PHOTO_CHECK_OPENAI_API_KEY);
  const upload = async (id: string) => {
    const { key } = await pictures.uploadUrl(id);
    files.set(key, JPEG);
    return key;
  };
  const face = (key: string) => key.replace(/\.jpg$/, '.face.jpg');
  const inFolder = (id: string) => [...files.keys()].filter((k) => k.startsWith(`${id}/`));
  const code = (w: Promise<unknown>) =>
    w.then(
      () => 'ok',
      (e) => `${e.getStatus?.()} ${e.getResponse?.().code}`,
    );
  const job = async (at: number) => {
    const s = new VoiceErasureService(cast(db), new VoiceUploadProvider(cast(supabase)), store);
    while ((await s.retryDue(new Date(at))).completed > 0);
  };
  const LATE = (LINK_DIES + 172_800) * 1000;

  it('two taps with the same key: one check, one picture', async () => {
    const id = await person('student', H);
    const key = await upload(id);
    const out = await Promise.all([1, 2, 3].map(() => code(pictures.save(id, key))));
    expect(out).toContain('ok');
    expect(out.every((o) => o === 'ok' || o === '422 profile.picture.key_used')).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    await job(LATE);
    expect(inFolder(id)).toEqual([face(key)]);
  });

  it('a removed picture does not come back by the same key', async () => {
    const id = await person('student', H);
    const key = await upload(id);
    await pictures.save(id, key);
    await pictures.remove(id);
    files.set(key, JPEG);
    expect(await code(pictures.save(id, key))).toBe('422 profile.picture.key_used');
    await job(LATE);
    expect([inFolder(id), (await pictures.own(id)).picture]).toEqual([[], null]);
  });

  it('the job comes an hour late, in the middle of the check: nothing is saved or left', async () => {
    const id = await person('student', H);
    const key = await upload(id);
    during = () => job(Date.now() + 2 * 3_600_000);
    expect(await code(pictures.save(id, key))).toMatch(/^503/);
    expect((await pictures.own(id)).picture).toBeNull();
    await job(LATE);
    const left = inFolder(id);
    expect(left).toEqual([]);
  });

  it('a removal during the check of the next picture: the newest wish stands, one file at most', async () => {
    const id = await person('student', H);
    await pictures.save(id, await upload(id));
    const key = await upload(id);
    during = () => pictures.remove(id);
    expect(await code(pictures.save(id, key))).toBe('ok');
    await job(LATE);
    expect(inFolder(id)).toEqual([face(key)]);
  });

  it("another person's file, written into the own row, is shown to nobody and never erased from there", async () => {
    const [id, other] = [await person('student', H), await person('student', N)];
    const key = await upload(other);
    await pictures.save(other, key);
    await db.userProfile.upsert({
      where: { user_id: id },
      create: { user_id: id, picture_key: face(key) },
      update: { picture_key: face(key) },
    });
    expect((await pictures.own(id)).picture).toBeNull();
    expect((await pictures.linksFor(id, [id])).size).toBe(0);
    expect((await pictures.linksFor(H, [id])).size).toBe(0);
    await pictures.remove(id);
    await job(LATE);
    expect(files.has(face(key))).toBe(true);
  });

  it('the scrub of a deleted account takes the file and the picture with it', async () => {
    const id = await person('coach', null);
    await pictures.save(id, await upload(id));
    expect((await pictures.linksFor(null, [id])).size).toBe(1);
    await db.user.update({
      where: { id },
      data: { deletion_scheduled_at: new Date(Date.now() - 60 * 86_400_000) },
    });
    const scrub = new GdprScrubService(cast(db), cast({ write: async () => undefined }));
    const report = await scrub.run({ dryRun: false, limit: 50 });
    expect(report.errors).toEqual([]);
    expect((await pictures.linksFor(null, [id])).size).toBe(0);
    await job(LATE);
    expect(inFolder(id)).toEqual([]);
  });
});
