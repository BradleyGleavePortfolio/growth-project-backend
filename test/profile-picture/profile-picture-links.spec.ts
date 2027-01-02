/**
 * PROFILE-PICTURE-BE: the apps read an open space every 10 seconds and load a picture anew when its link changed, so
 * the link of one picture stays the same for 5 minutes. The rule of who sees it is asked every time all the same.
 */
import type { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import {
  mintImageKey,
  pictureCopyKey,
  type CommunityImageStore,
} from '../../src/community/images/community-image-store';
import type { PrismaService } from '../../src/prisma.service';
import { ProfilePictureService } from '../../src/profile-picture/profile-picture.service';
import { cast } from '../engagement/_fake-db';

const [VIEWER, ANN, BEN] = ['1', '2', '3'].map((n) => `${n.repeat(8)}-1111-4111-8111-111111111111`);

describe('the links of pictures', () => {
  beforeEach(() => {
    process.env.VOICE_KEY_SIGNING_SECRET = 'made-up-secret-for-picture-links';
    jest.useFakeTimers({ now: new Date('2027-01-01T12:00:00Z') });
  });
  afterEach(() => {
    delete process.env.VOICE_KEY_SIGNING_SECRET;
    jest.useRealTimers();
  });

  const file = (id: string) => pictureCopyKey(mintImageKey(id, id, Date.now(), 'face1'));
  const person = (id: string, picture_key = file(id)) => ({
    id,
    role: 'student',
    coach_id: VIEWER,
    profile: { picture_key, picture_in_community: false },
    sub_coach_overlay_as_client: [],
  });
  const world = () => {
    const findMany = jest.fn(async () => [person(ANN)]);
    let n = 0;
    const createSignedDownloads = jest.fn(
      async (files: readonly { key: string }[]) =>
        new Map(files.map((f) => [f.key, `https://s.test/${f.key}?token=${++n}`])),
    );
    const pictures = new ProfilePictureService(
      cast<PrismaService>({ user: { findMany } }),
      cast<CommunityImageStore>({ createSignedDownloads }),
      cast<AiEgressService>({}),
    );
    const signed = () => createSignedDownloads.mock.calls.map(([files]) => files.map((f) => f.key));
    return { findMany, pictures, signed };
  };

  it('the same link for 5 minutes, and the rule asked at each read', async () => {
    const { findMany, pictures, signed } = world();
    const ann = person(ANN);
    const ben = person(BEN);
    findMany.mockResolvedValue([ann]);
    const first = (await pictures.linksFor(VIEWER, [ANN])).get(ANN);
    expect(first).toContain('token=1');

    jest.advanceTimersByTime(10_000);
    findMany.mockResolvedValue([ann, ben]);
    const both = await pictures.linksFor(VIEWER, [ANN, BEN]);
    expect([both.get(ANN), both.get(BEN)]).toEqual([first, expect.stringContaining('token=2')]);
    expect(signed()).toEqual([[ann.profile.picture_key], [ben.profile.picture_key]]);

    // Blocked, left or switched off meanwhile: no link, however fresh the one we have is.
    findMany.mockResolvedValue([]);
    expect((await pictures.linksFor(VIEWER, [ANN])).size).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(3);

    findMany.mockResolvedValue([ann]);
    jest.advanceTimersByTime(289_999);
    expect((await pictures.linksFor(VIEWER, [ANN])).get(ANN)).toBe(first);
    jest.advanceTimersByTime(1);
    expect((await pictures.linksFor(VIEWER, [ANN])).get(ANN)).toContain('token=3');
  });

  it('a new picture has a new link at once', async () => {
    const { findMany, pictures } = world();
    findMany.mockResolvedValue([person(ANN)]);
    const before = (await pictures.linksFor(VIEWER, [ANN])).get(ANN);
    findMany.mockResolvedValue([person(ANN)]);
    expect((await pictures.linksFor(VIEWER, [ANN])).get(ANN)).not.toBe(before);
  });
});
