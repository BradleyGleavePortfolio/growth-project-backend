/**
 * PROFILE-PICTURE-BE: a person's own picture, from the upload to its end, and the one rule of who sees it.
 *
 * The real ProfilePictureService, photo store, photo check, erasure ledger and account deletion on a replayed Postgres;
 * storage and the answers of the check are replaced. The world is test/utils/chat-photo-world.ts.
 */
import {
  bucket,
  chatPhotoWorld,
  files,
  JPEG,
  LINK_DIES,
  linkTo,
  storage,
  supabase,
} from '../utils/chat-photo-world';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import type { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import {
  COMMUNITY_IMAGES_BUCKET,
  CommunityImageStore,
  mintImageKey,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import {
  PHOTO_CHECK_MODEL,
  PHOTO_CHECK_RULES,
} from '../../src/community/images/community-photo-check';
import { VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { PrismaService } from '../../src/prisma.service';
import { exportedProfile, PROFILE_EXPORT_OMIT } from '../../src/profile-picture/profile-export';
import { ProfilePictureController } from '../../src/profile-picture/profile-picture.controller';
import { ProfilePictureService } from '../../src/profile-picture/profile-picture.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Deps = ConstructorParameters<typeof AccountDeletionService>;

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

(DB_URL ? describe : describe.skip)('PROFILE-PICTURE-BE', () => {
  const { db, H, S, N, person, newChat } = chatPhotoWorld(DB_URL);
  /** What the check answers: a score for each category named, or no answer. */
  let scores: Record<string, number> | null = {};
  const check = jest.fn(async (_client: unknown, _request: unknown) => {
    if (!scores) throw new Error('no answer');
    const all = Object.keys(PHOTO_CHECK_RULES).map((c) => [c, scores?.[c] ?? 0]);
    return { results: [{ categories: {}, category_scores: Object.fromEntries(all) }] };
  });
  const store = new CommunityImageStore(stored);
  const egress = cast<AiEgressService>({ openAiModerationCreate: check });
  const pictures = new ProfilePictureService(cast(db), store, egress);

  beforeEach(() => {
    process.env.PHOTO_CHECK_OPENAI_API_KEY = 'made-up';
    scores = {};
    check.mockClear();
  });
  afterAll(() => void delete process.env.PHOTO_CHECK_OPENAI_API_KEY);

  const upload = async (id: string) => {
    const { key } = await pictures.uploadUrl(id);
    files.set(key, JPEG);
    return key;
  };
  const faceOf = (key: string) => key.replace(/\.jpg$/, '.face.jpg');
  /** Gives a person a picture; answers its copy. */
  const add = async (id: string) => {
    const key = await upload(id);
    await pictures.save(id, key);
    return faceOf(key);
  };
  const saved = async (id: string) =>
    (await db.userProfile.findUnique({ where: { user_id: id }, select: { picture_key: true } }))
      ?.picture_key ?? null;
  const codeOf = (work: Promise<unknown>) =>
    work.then(
      () => 'ok',
      (e) => `${e.getStatus()} ${e.getResponse().code}`,
    );
  const inFolder = (id: string) => [...files.keys()].filter((k) => k.startsWith(`${id}/`));
  const job = async () => {
    const erasures = new VoiceErasureService(cast(db), new VoiceUploadProvider(stored), store);
    while ((await erasures.retryDue(new Date((LINK_DIES + 172_800) * 1000))).completed > 0);
  };

  it('is saved after the check said clean, for a coach as for a client; the check gets the picture alone', async () => {
    for (const id of [await person('student', H), await person('coach', null)]) {
      expect(await pictures.own(id)).toMatchObject({ picture: null, can_add: true });
      const key = await upload(id);
      const own = await pictures.save(id, key);
      expect(own).toMatchObject({
        picture: { url: linkTo(faceOf(key)) },
        show_in_community: false,
      });
      expect([await saved(id), files.has(faceOf(key))]).toEqual([faceOf(key), true]);
      const asked = check.mock.lastCall?.[1];
      expect(asked).toEqual({
        model: PHOTO_CHECK_MODEL,
        input: [{ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image/) } }],
      });
      expect(JSON.stringify(asked)).not.toContain(id);
      // The answer got lost and the app sends it again: the same picture, and no second check.
      check.mockClear();
      expect(await pictures.save(id, key)).toMatchObject({ picture: { url: linkTo(faceOf(key)) } });
      expect(check).not.toHaveBeenCalled();
      // The job takes the upload when its link dies, and never the picture.
      await job();
      expect(inFolder(id)).toEqual([faceOf(key)]);
    }
  });

  it.each([
    ['the check refuses it', { sexual: 0.99 }, '422 PHOTO_NOT_ALLOWED'],
    ['the check refuses it for self-harm', { 'self-harm/intent': 0.99 }, '422 PHOTO_NOT_ALLOWED'],
    ['the check does not answer', null, '503 PHOTO_CHECK_UNAVAILABLE'],
    ['the server has no key for the check', {}, '503 PHOTO_CHECK_UNAVAILABLE'],
  ])('%s: nothing is saved, and the picture before stays', async (why, answer, code) => {
    const id = await person('student', H);
    const before = await add(id);
    const alerts = await db.coachAlert.count();
    scores = answer;
    if (/no key/.test(why)) delete process.env.PHOTO_CHECK_OPENAI_API_KEY;
    const key = await upload(id);
    expect(await codeOf(pictures.save(id, key))).toBe(code);
    expect([await saved(id), files.has(faceOf(key))]).toEqual([before, false]);
    expect(await db.coachAlert.count()).toBe(alerts);
    // One try for each upload, so nobody changes the file between the check and the copy.
    scores = {};
    files.set(key, JPEG);
    expect(await codeOf(pictures.save(id, key))).toBe('422 profile.picture.key_used');
    await job();
    expect(inFolder(id)).toEqual([before]);
  });

  it('takes only an upload link of its own kind and its own person', async () => {
    const [id, other] = [await person('student', H), await person('student', H)];
    const chat = mintImageKey(id, H, Date.now(), 'chat1');
    files.set(chat, JPEG);
    for (const key of [await upload(other), chat, faceOf(await upload(id)), 'x']) {
      expect(await codeOf(pictures.save(id, key))).toBe('422 profile.picture.key_invalid');
    }
    expect([await saved(id), check.mock.calls]).toEqual([null, []]);
  });

  it('a new picture, and its removal, erase the file before it; of two at once one is left', async () => {
    const id = await person('student', H);
    const first = await add(id);
    const second = await add(id);
    expect([files.has(first), files.has(second)]).toEqual([false, true]);
    const keys = [await upload(id), await upload(id)];
    await Promise.all(keys.map((key) => pictures.save(id, key)));
    const last = await saved(id);
    expect(inFolder(id).filter((k) => k.endsWith('.face.jpg'))).toEqual([last]);
    // Storage is down just then: the job does it later.
    storage.down = /^remove/;
    expect(await pictures.remove(id)).toMatchObject({ picture: null });
    storage.down = null;
    await job();
    expect([await saved(id), inFolder(id)]).toEqual([null, []]);
    expect(await pictures.remove(id)).toMatchObject({ picture: null });
  });

  it('who sees it: the coach and the assigned coach always, a community by choice, nobody in a block', async () => {
    const { id } = await newChat(); // a client of H with S on their team
    const [friend, stranger] = [await person('student', H), await person('student', N)];
    const face = linkTo(await add(id));
    const sees = async (viewer: string | null, who = id, community = false) =>
      (await pictures.linksFor(viewer, [who, null, who], community)).get(who) ?? null;
    const row = async (community = false) =>
      Promise.all([id, H, S, N, friend, stranger, null].map((v) => sees(v, id, community)));

    expect(await row()).toEqual([face, face, face, null, null, null, null]);
    expect(await row(true)).toEqual([face, face, face, null, null, null, null]);
    expect(await pictures.showInCommunity(id, true)).toMatchObject({ show_in_community: true });
    // `community`: the caller has checked that they share a space. Everywhere else the choice opens nothing.
    expect(await row()).toEqual([face, face, face, null, null, null, null]);
    expect(await sees(friend, id, true)).toBe(face);
    await pictures.showInCommunity(id, false);
    expect(await sees(friend, id, true)).toBeNull();

    // A block, either way, closes it for everybody; so does the end of the assignment, and a move.
    await pictures.showInCommunity(id, true);
    const block = (blocker_id: string, blocked_id: string) =>
      db.userBlock.create({ data: { blocker_id, blocked_id } });
    await block(id, friend);
    await block(S, id);
    expect([await sees(friend, id, true), await sees(S, id, true)]).toEqual([null, null]);
    await db.userBlock.deleteMany({ where: { blocker_id: S } });
    expect(await sees(S)).toBe(face);
    await db.subCoachAssignment.updateMany({
      where: { client_id: id },
      data: { unassigned_at: new Date() },
    });
    expect(await sees(S)).toBeNull();
    await db.user.update({ where: { id }, data: { coach_id: N } });
    expect([await sees(H), await sees(N)]).toEqual([null, face]);

    // A coach's picture stands on the page an invite link opens: everybody but a person in a block.
    const coach = linkTo(await add(N));
    expect([await sees(null, N), await sees(id, N), await sees(stranger, N)]).toEqual([
      coach,
      coach,
      coach,
    ]);
    await block(stranger, N);
    expect(await sees(stranger, N)).toBeNull();
  });

  it('an assistant coach whose seat was closed sees nothing, also with the client still on their list', async () => {
    const head = await person('coach', null);
    const member = await person('coach', head);
    const client_id = await person('student', head);
    const pair = { head_coach_id: head, sub_coach_id: member };
    await db.teamSubCoachAssignment.create({ data: pair });
    await db.subCoachAssignment.create({ data: { ...pair, client_id } });
    const face = linkTo(await add(client_id));
    const sees = async () => (await pictures.linksFor(member, [client_id])).get(client_id) ?? null;
    expect(await sees()).toBe(face);
    await db.teamSubCoachAssignment.updateMany({
      where: pair,
      data: { archived_at: new Date() },
    });
    expect(await sees()).toBeNull();
  });

  it('initials when storage does not answer, and for a key that no check stands behind', async () => {
    const id = await person('student', H);
    await add(id);
    storage.down = /^sign-all/;
    // One that has given out no link of this picture yet.
    const fresh = new ProfilePictureService(cast(db), store, egress);
    expect((await fresh.linksFor(H, [id])).size).toBe(0);
    expect(await fresh.own(id)).toMatchObject({ picture: { url: null } });
    storage.down = null;
    // The sent copy of a photo of the chat, written past the server into the person's own row.
    const chat = sentImageKey(mintImageKey(id, H, Date.now(), 'chat1'));
    files.set(chat, JPEG);
    await db.userProfile.update({ where: { user_id: id }, data: { picture_key: chat } });
    expect((await pictures.linksFor(H, [id])).size).toBe(0);
  });

  it('goes with the account; a save that comes after it leaves nothing', async () => {
    const id = await person('student', H);
    await add(id);
    const late = await upload(id);
    const config = cast<Deps[2]>({ get: () => undefined });
    const none = async () => [];
    const deletion = new AccountDeletionService(
      cast<Deps[0]>(db),
      cast<Deps[1]>({ write: async () => undefined }),
      config,
      stored,
      cast<Deps[4]>({}),
      new AccountDeletionStorageService(config, stored, cast({})),
      cast<Deps[6]>({
        collectSubscriptionIds: none,
        collectUnboundAttemptSubscriptionIds: none,
        cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
      }),
      cast<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    // The account goes while the last picture is copied.
    storage.meanwhile = {
      at: /^copy/,
      run: () => deletion.finalizeUserDeletion(id, { mode: 'admin' }),
    };
    expect(await codeOf(pictures.save(id, late))).toMatch(/^(422|503)/);
    await job();
    expect([await saved(id), inFolder(id)]).toEqual([null, []]);
  });

  it('a whole profile never carries the key; the own export names the picture', async () => {
    const id = await person('student', H);
    await add(id);
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    try {
      const where = { user_id: id };
      const whole = await prisma.userProfile.findUniqueOrThrow({ where });
      for (const k of ['picture_key', 'picture_in_community', 'avatar_url']) {
        expect(whole).not.toHaveProperty(k);
      }
      const own = await prisma.userProfile.findUniqueOrThrow({ where, omit: PROFILE_EXPORT_OMIT });
      const exported = exportedProfile(own);
      expect(exported.profile_picture).toEqual({ saved: true, show_in_community: false });
      expect(JSON.stringify(exported)).not.toContain('.jpg');
    } finally {
      await prisma.$disconnect();
    }
  });

  // LS round 2: a link that is kept must not outlive the right to see it.
  describe('LS round 2: the kept link', () => {
    const signs = () => storage.calls.filter((c) => c.startsWith('sign-all')).length;
    const ask = async (viewer: string, who: string, community = true) =>
      (await pictures.linksFor(viewer, [who], community)).get(who) ?? null;

    it('is really kept, and is refused at once after switch, block, change, removal, move and deletion', async () => {
      const id = await person('student', H);
      const friend = await person('student', H);
      const first = await add(id);
      await pictures.showInCommunity(id, true);
      expect(await ask(friend, id)).toBe(linkTo(first));
      const n = signs();
      expect(await ask(friend, id)).toBe(linkTo(first));
      expect(await ask(H, id)).toBe(linkTo(first));
      expect(signs()).toBe(n); // kept: storage is not asked again
      // switch off, warm
      await pictures.showInCommunity(id, false);
      expect([await ask(friend, id), await ask(H, id)]).toEqual([null, linkTo(first)]);
      await pictures.showInCommunity(id, true);
      // block, warm, either way
      for (const pair of [
        { blocker_id: id, blocked_id: friend },
        { blocker_id: friend, blocked_id: id },
      ]) {
        await db.userBlock.create({ data: pair });
        expect(await ask(friend, id)).toBeNull();
        await db.userBlock.deleteMany({ where: pair });
        expect(await ask(friend, id)).toBe(linkTo(first));
      }
      expect(signs()).toBe(n);
      // change, warm: the old link opens nothing (the file is gone), the new one is given at once
      const second = await add(id);
      expect(files.has(first)).toBe(false);
      expect(await ask(friend, id)).toBe(linkTo(second));
      // removed, warm
      await pictures.remove(id);
      expect([await ask(friend, id), await ask(H, id), files.has(second)]).toEqual([null, null, false]);
      // moved to another coach, warm
      const third = await add(id);
      expect(await ask(H, id, false)).toBe(linkTo(third));
      await db.user.update({ where: { id }, data: { coach_id: N } });
      expect([await ask(H, id, false), await ask(N, id, false)]).toEqual([null, linkTo(third)]);
      // account ended, warm
      await db.user.update({ where: { id }, data: { deleted_at: new Date() } });
      expect(await ask(N, id, false)).toBeNull();
    });

    it('a removal while the link is being signed: the next read has none', async () => {
      const id = await person('student', H);
      await add(id);
      const fresh = new ProfilePictureService(cast(db), store, egress);
      storage.meanwhile = { at: /^sign-all/, run: () => pictures.remove(id) };
      await fresh.linksFor(H, [id]);
      expect((await fresh.linksFor(H, [id])).size).toBe(0);
    });

    it('the links told to end by expires_at live at least that long', async () => {
      const id = await person('student', H);
      const key = await add(id);
      let signedAt = 0;
      const clock = jest.spyOn(Date, 'now');
      const t0 = 1_800_000_000_000;
      try {
        clock.mockReturnValue(t0);
        const own = new ProfilePictureService(cast(db), store, egress);
        const controller = new ProfilePictureController(own);
        const req = cast<Parameters<ProfilePictureController['people']>[0]>({ user: { id: H } });
        await controller.people(req, cast({ ids: [id] }));
        signedAt = t0;
        clock.mockReturnValue(t0 + 299_000);
        const n = signs();
        const answer = await controller.people(req, cast({ ids: [id] }));
        const mine = await own.own(id);
        expect(signs()).toBe(n);
        expect(answer.pictures[id]).toBe(linkTo(key));
        const end = signedAt + 900_000;
        expect({
          own: Date.parse(mine.expires_at) <= end,
          people: Date.parse(answer.expires_at) <= end,
        }).toEqual({ own: true, people: true });
      } finally {
        clock.mockRestore();
      }
    });
  });
});
