/**
 * SC-BE3 (agent 168): photos in the space chat (#167-7 IMAGES op 1).
 *
 * One private bucket, `community-images` (migration 20270502009200: JPEG only,
 * 10 MB, no API role may touch its objects). The phone never reads or writes
 * storage on its own: the server checks space access, then signs one upload
 * for a key it minted, checks the object at send, and signs a short-lived
 * read on every list row. The store is the voice note store with this bucket
 * and key rule, so sign, stat and the durable erasure path are the voice
 * code, unchanged (voice-erasure.ts kind 'image_object').
 *
 * Key: `<uploader id>/<space id>-<13-digit ms>-<16 hex nonce>-<32 hex mac>.jpg`.
 * The MAC (HMAC-SHA256 under the voice key secret, its own `img1` domain)
 * binds uploader, space, time and nonce, so a key is never guessable and is
 * accepted at send only by the uploader, in that space, within 10 minutes.
 * Flat files under the uploader folder: account erasure empties that folder.
 *
 * FX-1139 (one link, one upload): Supabase fixes a signed upload link's life
 * (2 hours today) and cannot revoke it, so nothing is ever read from the
 * upload path. Send copies the checked upload to `<key minus .jpg>.sent.jpg`,
 * a path no upload link is ever signed for, and reads sign only that copy.
 * Before a link is handed out, an `image_upload` erasure row is recorded, due
 * when the link's token expires: the upload object is erased then, sent or
 * not, so a replay after a delete or Hide never survives and never shows.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { VoiceUploadProvider } from '../voice/voice-upload.provider';
import { normalizesToItself, voiceKeySecret } from '../voice/voice-storage-key';
import type { VoiceErasureTarget } from '../voice/voice-erasure';
import { carriesLocation } from './image-location';

export const COMMUNITY_IMAGES_BUCKET = 'community-images';
export const IMAGE_MIME = 'image/jpeg';
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** How long a minted key is good for at send, and the signed read life (seconds). */
export const IMAGE_UPLOAD_TTL_SEC = 600;
export const IMAGE_READ_TTL_SEC = 900;

/** FEATURE_COMMUNITY_IMAGES: on only for the exact value "true" (default off). */
export const communityImagesEnabled = (): boolean =>
  process.env.FEATURE_COMMUNITY_IMAGES === 'true';

const unavailable = () =>
  new ServiceUnavailableException({
    error: 'unavailable',
    code: 'community.image.storage_unavailable',
  });

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_RE = new RegExp(
  `^([A-Za-z0-9-]{1,64})/(${UUID})-(\\d{13})-([0-9a-f]{16})-([0-9a-f]{32})(\\.sent|\\.face)?\\.jpg$`,
);
const UPLOAD_LINK_FALLBACK_MS = 24 * 3600 * 1000;
const SWEEP_MARGIN_MS = 5 * 60 * 1000;

/** FX-1139: the published copy of an upload. */
export const sentImageKey = (uploadKey: string): string => uploadKey.replace(/\.jpg$/, '.sent.jpg');

/**
 * PROFILE-PICTURE-BE: the saved copy of a profile picture. A name of its own: only ProfilePictureService.save makes one,
 * after the photo check, so no photo of a chat or a meal is ever somebody's picture.
 */
export const pictureCopyKey = (uploadKey: string): string =>
  uploadKey.replace(/\.jpg$/, '.face.jpg');
export const isPictureCopy = (key: string, ownerId: string): boolean =>
  isImageStoreKey(key, ownerId) && key.endsWith('.face.jpg');
/** What a saved picture leaves in storage: the copy and its upload. */
export const pictureErasureTargets = (copyKey: string): VoiceErasureTarget[] => [
  { kind: 'image_object', target: copyKey },
  { kind: 'image_object', target: copyKey.replace(/\.face\.jpg$/, '.jpg') },
];

/** FX-1139 B2: a photo row is a message's own only if the message is a photo by its author, in its space. */
export const isOwnImage = (
  m: { kind: string; sender_id: string; cohort_id: string | null } | undefined,
  i: { author_id: string; cohort_id: string },
): boolean => m?.kind === 'image' && m.sender_id === i.author_id && m.cohort_id === i.cohort_id;

/** FX-1139: every object a photo message leaves (its sent copy and its upload), for delete, Hide and erasure. */
export const imageErasureTargets = (sentKey: string): VoiceErasureTarget[] => [
  { kind: 'image_object', target: sentKey },
  { kind: 'image_object', target: sentKey.replace(/\.sent\.jpg$/, '.jpg') },
];

/** When the upload object may be swept: the link token's `exp`, else 24 h, plus a margin. */
function sweepAfter(token: string | undefined, nowMs: number): Date {
  let exp = NaN;
  try {
    exp =
      Number(
        JSON.parse(Buffer.from(String(token).split('.')[1] ?? '', 'base64url').toString('utf8'))
          .exp,
      ) * 1000;
  } catch {
    // not a JWT: fall back to the long bound
  }
  return new Date(
    (Number.isFinite(exp) && exp > nowMs ? exp : nowMs + UPLOAD_LINK_FALLBACK_MS) + SWEEP_MARGIN_MS,
  );
}

/**
 * MEAL-PHOTO-BE: 'img1' signs a space photo key, 'meal1' a meal photo key (its uuid is random, not a space),
 * CHAT-PHOTO-BE: 'chat1' a photo key of the coach and client chat (a random uuid too),
 * PROFILE-PICTURE-BE: 'face1' a profile picture (a random uuid too),
 * so a key minted for one never verifies as the other.
 */
type KeyDomain = 'img1' | 'meal1' | 'chat1' | 'face1';

function macFor(
  secret: Buffer,
  owner: string,
  cohort: string,
  ts: string,
  nonce: string,
  domain: KeyDomain = 'img1',
): string {
  return createHmac('sha256', secret)
    .update(`${domain}|${owner}|${cohort}|${ts}|${nonce}`)
    .digest('hex')
    .slice(0, 32);
}

/** Shape, owner and normalization only (sign, stat, erase); never proof the server minted it. */
export function isImageStoreKey(key: string, ownerId?: string): boolean {
  const m = typeof key === 'string' ? KEY_RE.exec(key) : null;
  return (
    !!m &&
    (ownerId === undefined || m[1] === ownerId) &&
    normalizesToItself(COMMUNITY_IMAGES_BUCKET, key)
  );
}

export function mintImageKey(
  ownerId: string,
  cohortId: string,
  nowMs = Date.now(),
  domain: KeyDomain = 'img1',
): string {
  const secret = voiceKeySecret();
  if (!secret) throw unavailable();
  const ts = String(nowMs).padStart(13, '0');
  const nonce = randomBytes(8).toString('hex');
  const key = `${ownerId}/${cohortId}-${ts}-${nonce}-${macFor(secret, ownerId, cohortId, ts, nonce, domain)}.jpg`;
  if (!isImageStoreKey(key, ownerId)) throw new Error('image key: unsupported owner or space id');
  return key;
}

/** MEAL-PHOTO-BE: a meal photo upload key, the image key's shape with a fresh random uuid and the 'meal1' MAC. */
export const mintMealImageKey = (ownerId: string, nowMs = Date.now()): string =>
  mintImageKey(ownerId, randomUUID(), nowMs, 'meal1');

function keyProof(
  key: string,
  ownerId: string,
  nowMs: number,
  domain: KeyDomain,
  cohortId?: string,
): boolean {
  const m = isImageStoreKey(key, ownerId) ? KEY_RE.exec(key) : null;
  const secret = voiceKeySecret();
  if (!m || !secret || (cohortId !== undefined && m[2] !== cohortId) || m[6]) return false;
  const want = Buffer.from(macFor(secret, ownerId, m[2], m[3], m[4], domain), 'utf8');
  const given = Buffer.from(m[5], 'utf8');
  const age = nowMs - Number(m[3]);
  return (
    want.length === given.length &&
    timingSafeEqual(want, given) &&
    age > -300_000 &&
    age <= IMAGE_UPLOAD_TTL_SEC * 1000
  );
}

/** True only for an upload key this server minted for this uploader and this space, still inside its window. */
export function isPublishableImageKey(
  key: string,
  ownerId: string,
  cohortId: string,
  nowMs = Date.now(),
): boolean {
  return keyProof(key, ownerId, nowMs, 'img1', cohortId);
}

/** MEAL-PHOTO-BE: true only for a meal upload key this server minted for this uploader, still inside its window. */
export function isAttachableMealKey(key: string, ownerId: string, nowMs = Date.now()): boolean {
  return keyProof(key, ownerId, nowMs, 'meal1');
}

/** CHAT-PHOTO-BE: the same for a photo of the coach and client chat. */
export function isSendableChatKey(key: string, ownerId: string, nowMs = Date.now()): boolean {
  return keyProof(key, ownerId, nowMs, 'chat1');
}

/** PROFILE-PICTURE-BE: the same for a profile picture. */
export function isOwnPictureUpload(key: string, ownerId: string, nowMs = Date.now()): boolean {
  return keyProof(key, ownerId, nowMs, 'face1');
}

/** PHOTO-GPS: 'has_location' = the photo carries a location (image-location.ts); send refuses it. */
export type ImageCheck =
  | 'ok'
  | 'missing'
  | 'not_jpeg'
  | 'too_large'
  | 'has_location'
  | 'unavailable';

@Injectable()
export class CommunityImageStore extends VoiceUploadProvider {
  bucket(): string {
    return COMMUNITY_IMAGES_BUCKET;
  }

  ttlSeconds(): number {
    return IMAGE_READ_TTL_SEC;
  }

  isStoreKey(key: string, ownerId?: string): boolean {
    return isImageStoreKey(key, ownerId);
  }

  /** One signed upload (no upsert) for a freshly minted key in this space, and when its object may be swept. */
  async signUpload(
    ownerId: string,
    cohortId: string,
  ): Promise<{ upload_url: string; key: string; expires_at: string; sweep_at: Date }> {
    return this.signKey(mintImageKey(ownerId, cohortId));
  }

  /** MEAL-PHOTO-BE: the same signed upload for a freshly minted meal photo key. */
  async signMealUpload(
    ownerId: string,
  ): Promise<{ upload_url: string; key: string; expires_at: string; sweep_at: Date }> {
    return this.signKey(mintMealImageKey(ownerId));
  }

  /** CHAT-PHOTO-BE: the same signed upload for a photo of the coach and client chat. */
  async signChatUpload(ownerId: string) {
    return this.signKey(mintImageKey(ownerId, randomUUID(), Date.now(), 'chat1'));
  }

  /** PROFILE-PICTURE-BE: the same signed upload for a profile picture. */
  async signPictureUpload(ownerId: string) {
    return this.signKey(mintImageKey(ownerId, randomUUID(), Date.now(), 'face1'));
  }

  /**
   * CHAT-PHOTO-BE: a signed read of many photos in one storage call, by key. A key outside its owner's folder is never
   * sent; one that could not be signed is not in the answer.
   */
  async createSignedDownloads(
    files: readonly { key: string; ownerId: string }[],
  ): Promise<Map<string, string>> {
    const keys = files.filter((f) => this.isStoreKey(f.key, f.ownerId)).map((f) => f.key);
    if (keys.length === 0) return new Map();
    try {
      const { data } = await this.supabase
        .getClient()
        .storage.from(this.bucket())
        .createSignedUrls(keys, IMAGE_READ_TTL_SEC);
      return new Map(
        (data ?? []).flatMap((d) => (d.path && d.signedUrl ? [[d.path, d.signedUrl]] : [])),
      );
    } catch {
      return new Map();
    }
  }

  private async signKey(
    key: string,
  ): Promise<{ upload_url: string; key: string; expires_at: string; sweep_at: Date }> {
    try {
      const { data, error } = await this.supabase
        .getClient()
        .storage.from(this.bucket())
        .createSignedUploadUrl(key);
      if (error || !data?.signedUrl) throw new Error(error?.message ?? 'no signed URL');
      const now = Date.now();
      const expires = new Date(now + IMAGE_UPLOAD_TTL_SEC * 1000).toISOString();
      return {
        upload_url: data.signedUrl,
        key,
        expires_at: expires,
        sweep_at: sweepAfter(data.token, now),
      };
    } catch {
      throw unavailable();
    }
  }

  /** FX-1139: copy a checked upload to its sent key (storage refuses if that key exists); 503 on failure. */
  async publish(uploadKey: string, copyKey = sentImageKey(uploadKey)): Promise<void> {
    try {
      const { error } = await this.supabase
        .getClient()
        .storage.from(this.bucket())
        .copy(uploadKey, copyKey);
      if (!error) return;
    } catch {
      // storage down: refused below
    }
    throw unavailable();
  }

  /**
   * At send: the object is at the exact key, says JPEG, starts with the JPEG bytes and is under the cap.
   * PHOTO-GPS: then it carries no location. FR-1187R2 (LS-1187R2 B2): the whole photo is read (at
   * most IMAGE_MAX_BYTES, 10 MB, the cap checked above), so a location between scans, in a thumbnail or
   * after the picture is found. A download shorter than the photo is never judged: 'unavailable' (503,
   * the phone may retry).
   */
  async check(key: string, ownerId: string): Promise<{ result: ImageCheck; size: number }> {
    const stat = await this.statObject(key, ownerId);
    if (stat.state !== 'present') return { result: stat.state, size: 0 };
    const size = stat.size ?? 0;
    if (size <= 0 || size > IMAGE_MAX_BYTES)
      return { result: size <= 0 ? 'missing' : 'too_large', size };
    if (stat.contentType !== IMAGE_MIME) return { result: 'not_jpeg', size };
    const url = await this.createSignedDownload(key, 60, ownerId);
    if (!url) return { result: 'unavailable', size };
    try {
      const res = await fetch(url, { headers: { Range: `bytes=0-${size - 1}` } });
      // An error page of storage says nothing about the photo.
      if (!res.ok) return { result: 'unavailable', size };
      const photo = new Uint8Array(await res.arrayBuffer());
      if (!(photo[0] === 0xff && photo[1] === 0xd8 && photo[2] === 0xff))
        return { result: 'not_jpeg', size };
      if (photo.length < size) return { result: 'unavailable', size };
      return { result: carriesLocation(photo.subarray(0, size)) ? 'has_location' : 'ok', size };
    } catch {
      return { result: 'unavailable', size };
    }
  }
}
