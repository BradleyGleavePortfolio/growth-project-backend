import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AiEgressService } from '../ai-egress/ai-egress.service';
import { photoCheckKey } from '../common/env-validation';
import {
  CommunityImageStore,
  IMAGE_READ_TTL_SEC,
  isOwnPictureUpload,
  isPictureCopy,
  pictureCopyKey,
  pictureErasureTargets,
} from '../community/images/community-image-store';
import { assertPhotoAllowed } from '../community/images/community-photo-check';
import {
  attemptVoiceErasures,
  recordVoiceErasures,
  type VoiceErasureRow,
} from '../community/voice/voice-erasure';
import { notInBlockWith } from '../messaging/block-pair';
import { PrismaService } from '../prisma.service';

/** What a person is told about their own picture. `url` is null when no link could be signed just now. */
export interface OwnPicture {
  picture: { url: string | null } | null;
  expires_at: string;
  show_in_community: boolean;
  can_add: boolean;
}

/** A copy that no profile stands on is erased an hour after its claim. */
const CLAIM_MS = 3_600_000;
/**
 * A link is given out again for this long: the apps read an open space every 10 seconds and load a picture anew when
 * its link changed. Who may see it is asked each time before, so this gives nobody a picture longer.
 */
const LINK_REUSE_MS = 300_000;
/** A list never waits longer than this for its pictures: it comes with initials. */
const LINKS_WAIT_MS = 2_000;

const refused = (why: string) =>
  new UnprocessableEntityException({ error: 'invalid_image', code: `profile.picture.${why}` });
const unavailable = () =>
  new ServiceUnavailableException({
    error: 'unavailable',
    code: 'profile.picture.storage_unavailable',
  });
/** When the oldest link that can be in an answer ends. */
const expiry = () => new Date(Date.now() + IMAGE_READ_TTL_SEC * 1000 - LINK_REUSE_MS).toISOString();

/** PROFILE-PICTURE-BE: this server takes pictures, as far as it can check them (GET /auth/me `profile_pictures`). */
export const takesPictures = (): boolean => photoCheckKey() !== null;

/**
 * PROFILE-PICTURE-BE: everything about a person's own picture: the upload, the checks, the saved file, its end, and
 * (linksFor) the one rule of who sees it.
 *
 * The file lies in the photo store of the space chat (community-image-store.ts), in the person's folder, with a key
 * kind and a copy name of its own. Nothing is saved before OpenAI's check said clean (community-photo-check.ts).
 */
@Injectable()
export class ProfilePictureService {
  private readonly logger = new Logger(ProfilePictureService.name);
  /** The links of the last LINK_REUSE_MS by file, the oldest first. A new picture is a new file. */
  private readonly links = new Map<string, { url: string; until: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CommunityImageStore,
    private readonly egress: AiEgressService,
  ) {}

  /**
   * The pictures `viewerId` may see among these people, by person, as links that end. Who is not in the answer is
   * shown by the initials, and nobody learns why. Two reads and one storage call, however many people.
   *
   *  - a coach: everybody, signed in or not (null), as on the page of an invite link;
   *  - a client: the client, the own coach, and the assistant coach who has this client now;
   *  - a client who chose it: also who reads them in a community (`community`; the caller has checked that already).
   *
   * Nobody in a block, either way. Never throws: no answer is no picture.
   */
  async linksFor(
    viewerId: string | null,
    people: readonly (string | null | undefined)[],
    community = false,
  ): Promise<Map<string, string>> {
    const ids = [...new Set(people)].filter((id): id is string => !!id);
    if (ids.length === 0) return new Map();
    try {
      const rows = await this.prisma.user.findMany({
        where: {
          id: { in: ids },
          deleted_at: null,
          profile: { picture_key: { not: null } },
          ...(viewerId ? notInBlockWith(viewerId) : {}),
        },
        select: {
          id: true,
          role: true,
          coach_id: true,
          profile: { select: { picture_key: true, picture_in_community: true } },
          sub_coach_overlay_as_client: {
            where: { sub_coach_id: viewerId ?? '', unassigned_at: null },
            select: {
              head_coach_id: true,
              sub_coach: {
                select: {
                  coach_id: true,
                  sub_coach_assignments_as_sub: {
                    where: { archived_at: { not: null } },
                    select: { head_coach_id: true },
                  },
                },
              },
            },
          },
        },
      });
      const files = rows.flatMap((p) => {
        const key = p.profile?.picture_key;
        const assigned = p.sub_coach_overlay_as_client.some(
          (a) =>
            a.head_coach_id === p.coach_id &&
            a.sub_coach.coach_id === p.coach_id &&
            // A closed seat ends the membership (sub-coach-scope.service.ts).
            !a.sub_coach.sub_coach_assignments_as_sub.some((s) => s.head_coach_id === p.coach_id),
        );
        const sees =
          p.role !== 'student' ||
          (viewerId !== null && (p.id === viewerId || p.coach_id === viewerId || assigned)) ||
          (community && p.profile?.picture_in_community === true);
        return key && sees && isPictureCopy(key, p.id) ? [{ key, ownerId: p.id }] : [];
      });
      const urls = await this.sign(files);
      return new Map(
        files.flatMap(({ key, ownerId }) => {
          const url = urls.get(key);
          return url ? [[ownerId, url] as const] : [];
        }),
      );
    } catch {
      this.logger.warn('profile pictures: no answer, shown by initials');
      return new Map();
    }
  }

  async own(userId: string): Promise<OwnPicture> {
    const row = await this.prisma.userProfile.findUnique({
      where: { user_id: userId },
      select: { picture_key: true, picture_in_community: true },
    });
    const key = row?.picture_key;
    const has = !!key && isPictureCopy(key, userId);
    return {
      picture: has ? { url: (await this.sign([{ key, ownerId: userId }])).get(key) ?? null } : null,
      expires_at: expiry(),
      show_in_community: row?.picture_in_community ?? false,
      can_add: takesPictures(),
    };
  }

  /** One signed upload; the erasure of its file, due when the link dies, is recorded before the link is given out. */
  async uploadUrl(userId: string) {
    const { sweep_at, ...link } = await this.store.signPictureUpload(userId).catch(() => {
      throw unavailable();
    });
    const upload = [{ kind: 'image_upload' as const, target: link.key }];
    await recordVoiceErasures(this.prisma, upload, 'upload_expiry', sweep_at);
    return link;
  }

  /**
   * An upload becomes the picture. Each key has one try, claimed before the file is read: so the file that was checked
   * is the file that is copied. The claim is also the erasure of the copy, due in an hour, and is closed in the
   * transaction that saves the key: whatever stops this between, the 10-minute job erases what it left.
   */
  async save(userId: string, key: string): Promise<OwnPicture> {
    const copy = pictureCopyKey(key);
    if (await this.isSaved(userId, copy)) return this.own(userId);
    if (!isOwnPictureUpload(key, userId)) throw refused('key_invalid');
    if (!(await this.claim(copy))) throw refused('key_used');
    const { result, size } = await this.store.check(key, userId);
    if (result === 'unavailable') throw unavailable();
    if (result !== 'ok') {
      // Erased now, or when its link dies if storage does not answer.
      await this.store.removeObjects([key]);
      throw refused(result);
    }
    // No alert to the coach on a refusal for self-harm: the privacy page does not say so for this picture.
    await assertPhotoAllowed(this.egress, this.store, key, userId, size, '');
    await this.store.publish(key, copy).catch(() => {
      throw unavailable();
    });
    let before: VoiceErasureRow[];
    try {
      before = await this.swap(userId, copy);
    } catch (err) {
      // Saved after all: only the answer of the commit was lost. What was there before is erased by the job.
      if (await this.isSaved(userId, copy).catch(() => false)) return this.own(userId);
      throw err;
    }
    await this.erase(before);
    return this.own(userId);
  }

  async remove(userId: string): Promise<OwnPicture> {
    await this.erase(await this.swap(userId, null));
    return this.own(userId);
  }

  async showInCommunity(userId: string, picture_in_community: boolean): Promise<OwnPicture> {
    await this.prisma.userProfile.upsert({
      where: { user_id: userId },
      create: { user_id: userId, picture_in_community },
      update: { picture_in_community },
      select: { id: true },
    });
    return this.own(userId);
  }

  /**
   * Puts the key on the profile and records the erasure of the file before it, in one short transaction. The account's
   * row is held: two saves follow each other, so each erases the one before it, and nothing is saved on an account that
   * is gone (its deletion holds the same row and empties the folder after).
   */
  private async swap(userId: string, picture_key: string | null): Promise<VoiceErasureRow[]> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const [user] = await tx.$queryRaw<{ gone: boolean }[]>`
        SELECT "deleted_at" IS NOT NULL AS "gone" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
      if (!user || user.gone) throw refused('key_invalid');
      const where = { user_id: userId };
      const row = await tx.userProfile.findUnique({ where, select: { picture_key: true } });
      if (row || picture_key) {
        await tx.userProfile.upsert({
          where,
          create: { user_id: userId, picture_key },
          update: { picture_key },
          select: { id: true },
        });
      }
      if (picture_key) {
        const claim = await tx.communityVoiceErasure.updateMany({
          where: { kind: 'image_object', target: picture_key, completed_at: null, attempts: 0 },
          data: { completed_at: new Date(), last_error: 'kept: it is a profile picture' },
        });
        // The hour was over and the job has taken the copy.
        if (claim.count !== 1) throw unavailable();
      }
      const old = row?.picture_key;
      if (!old || old === picture_key || !isPictureCopy(old, userId)) return [];
      return recordVoiceErasures(tx, pictureErasureTargets(old), 'author_delete');
    });
  }

  private async isSaved(userId: string, copy: string): Promise<boolean> {
    const where = { user_id: userId, picture_key: copy };
    return (await this.prisma.userProfile.count({ where })) > 0;
  }

  /** False when this key had its try. */
  private async claim(target: string): Promise<boolean> {
    const next_attempt_at = new Date(Date.now() + CLAIM_MS);
    try {
      await this.prisma.communityVoiceErasure.create({
        data: { kind: 'image_object', target, reason: 'upload_expiry', next_attempt_at },
      });
      return true;
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return false;
      throw err;
    }
  }

  /** After commit: tries the recorded erasures now; what storage refuses stays open for the 10-minute job. */
  private async erase(rows: VoiceErasureRow[]): Promise<void> {
    try {
      await attemptVoiceErasures(this.prisma, { images: this.store }, rows, this.logger);
    } catch {
      this.logger.warn('profile picture erasure: left open for the erasure job');
    }
  }

  /** One storage call for the links we do not have, and no more than LINKS_WAIT_MS of anybody's time. */
  private async sign(files: { key: string; ownerId: string }[]): Promise<Map<string, string>> {
    const now = Date.now();
    for (const [key, link] of this.links) {
      if (link.until > now) break;
      this.links.delete(key);
    }
    const urls = new Map<string, string>();
    const missing = files.filter(({ key }) => {
      const link = this.links.get(key);
      if (!link || link.until <= now) return true;
      urls.set(key, link.url);
      return false;
    });
    if (missing.length === 0) return urls;
    const signed = this.store.createSignedDownloads(missing).then((fresh) => {
      for (const [key, url] of fresh) {
        this.links.delete(key);
        this.links.set(key, { url, until: now + LINK_REUSE_MS });
      }
      return fresh;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Map<string, string>>((resolve) => {
      timer = setTimeout(() => resolve(new Map()), LINKS_WAIT_MS);
    });
    try {
      for (const [key, url] of await Promise.race([signed, late])) urls.set(key, url);
      return urls;
    } finally {
      clearTimeout(timer);
    }
  }
}
