import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { CoachMessage, Prisma } from '@prisma/client';
import { setTimeout as pause } from 'timers/promises';
import { z } from 'zod';
import {
  CommunityImageStore,
  IMAGE_READ_TTL_SEC,
  imageErasureTargets,
  isImageStoreKey,
  isSendableChatKey,
  sentImageKey,
} from '../community/images/community-image-store';
import {
  attemptVoiceErasures,
  recordVoiceErasures,
  type VoiceErasureRow,
  type VoiceErasureTarget,
} from '../community/voice/voice-erasure';
import { PrismaService } from '../prisma.service';
import { messagingError, MESSAGING_ERRORS, photoError } from './messaging-errors';

/**
 * CHAT-PHOTO-BE (#203-D117 op 1): one to three photos in the chat of a coach and a client. Every rule of a chat photo
 * is here: its upload link, the checks at send, the card it is stored as, what a person sees, what a delete takes.
 *
 * The files are in the photo store of the space chat and the meals (community-image-store.ts), in the sender's folder,
 * with a key kind of their own. A stored key never leaves the server: people get links of 15 minutes.
 */
export const PHOTO_CARD_TYPE = 'photo';
export const CHAT_PHOTOS_MAX = 3;

/** One photo of a send: the key of its upload link and how large it is. */
export interface ChatPhotoInput {
  key: string;
  width: number;
  height: number;
}
type Write = (
  db: Prisma.TransactionClient,
  more: Pick<Prisma.CoachMessageUncheckedCreateInput, 'body' | 'card'>,
) => Promise<CoachMessage>;
type Still = (db: Prisma.TransactionClient) => Promise<void>;
type StoredCard = { card_type: string; snapshot: Prisma.JsonValue } | null | undefined;

const count = z.number().int().positive();
const storedPhoto = z.strictObject({
  key: z.string(),
  width: count,
  height: count,
  size_bytes: count,
});
const photoCard = z.strictObject({
  photos: z.array(storedPhoto).min(1).max(CHAT_PHOTOS_MAX),
  words: z.boolean(),
});
type PhotoCard = z.infer<typeof photoCard>;

/** A stored photo card, or null: another card, a damaged one, or a file that is not its sender's own sent copy. */
function readPhotoCard(card: StoredCard, senderId: string | null): PhotoCard | null {
  if (card?.card_type !== PHOTO_CARD_TYPE || !senderId) return null;
  const { data } = photoCard.safeParse(card.snapshot);
  const own = (p: { key: string }) =>
    isImageStoreKey(p.key, senderId) && p.key.endsWith('.sent.jpg');
  return data?.photos.every(own) ? data : null;
}

/** The photos of a stored card, in order; none for another card or a damaged one. */
export const photosOfCard = (card: StoredCard, senderId: string | null): PhotoCard['photos'] =>
  readPhotoCard(card, senderId)?.photos ?? [];

/** Every object the photos of a stored card leave: the sent copy and the upload of each. */
export const chatPhotoErasures = (
  card: StoredCard,
  senderId: string | null,
): VoiceErasureTarget[] => photosOfCard(card, senderId).flatMap((p) => imageErasureTargets(p.key));

/** The line of a photo message without words is made here, so there is nothing to edit. */
export const isWordlessPhoto = (card: StoredCard, senderId: string | null): boolean =>
  readPhotoCard(card, senderId)?.words === false;

/** Photos go with words only, under a message key that makes a second try the same message. */
export function assertPhotoSend(send: {
  client_message_id?: string;
  voice?: unknown;
  card?: unknown;
}): void {
  if (!send.client_message_id) {
    throw messagingError(HttpStatus.BAD_REQUEST, MESSAGING_ERRORS.IDEMPOTENCY_KEY_INVALID);
  }
  if (send.voice || send.card) throw photoError(HttpStatus.BAD_REQUEST, 'not_alone');
}

const refused = (why: Parameters<typeof photoError>[1]) =>
  photoError(HttpStatus.UNPROCESSABLE_ENTITY, why, 'invalid_image');
const unavailable = () =>
  photoError(HttpStatus.SERVICE_UNAVAILABLE, 'storage_unavailable', 'unavailable');
const codeOf = (err: unknown) => (err as { code?: string }).code;

/** A copy that no message stands on is erased an hour after its claim. */
const CLAIM_MS = 3_600_000;
/** A send writes its row this soon after its claims, or never: Prisma waits 2 seconds for a connection. */
const ROW_AFTER_CLAIM_MS = 3_000;
/** How long the row of a photo message may wait for another try, for storage and for a deletion. */
const TRANSACTION = { timeout: 15_000 };

@Injectable()
export class ChatPhotosService {
  private readonly logger = new Logger(ChatPhotosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CommunityImageStore,
  ) {}

  /** One signed upload; the erasure of its file, due when the link dies, is recorded before the link is given out. */
  async uploadUrl(userId: string) {
    const { sweep_at, ...link } = await this.store.signChatUpload(userId).catch(() => {
      throw unavailable();
    });
    const upload = [{ kind: 'image_upload' as const, target: link.key }];
    await recordVoiceErasures(this.prisma, upload, 'upload_expiry', sweep_at);
    return link;
  }

  /**
   * Checks the photos and claims their copies, then writes the message with its card, publishes the copies and closes
   * the claims in one transaction. The row comes first, so of two sends with one message key the second waits there
   * and fails, and has published nothing. `create` writes the row through the client it is given.
   *
   * `still` throws when this message may not be sent any more. It is asked twice in that transaction: right after the
   * row, which waits for a deletion of either account, so nothing is copied for an account that is gone; and after
   * the copies, for what happened while storage worked. A refused send leaves its claims open, for the job.
   */
  async save(
    senderId: string,
    photos: ChatPhotoInput[],
    written: string | null,
    create: Write,
    still: Still,
  ): Promise<CoachMessage> {
    if (!(await this.unused(photos, senderId))) return this.usedBefore(photos, create, still);
    const snapshot: PhotoCard = { photos: [], words: written !== null };
    // One after the other: each file is read whole.
    for (const { key, width, height } of photos) {
      const size_bytes = await this.checkFile(key, senderId);
      snapshot.photos.push({ key: sentImageKey(key), width, height, size_bytes });
    }
    const body = written ?? (photos.length === 1 ? 'Photo' : `${photos.length} photos`);
    const card = { create: { card_type: PHOTO_CARD_TYPE, snapshot } };
    const copies = snapshot.photos.map((p) => p.key);
    if (!(await this.claim(copies))) return this.usedBefore(photos, create, still);
    const made: { row?: CoachMessage } = {};
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = (made.row = await create(tx, { body, card }));
        await still(tx);
        for (const { key } of photos) {
          await this.store.publish(key).catch(() => {
            throw unavailable();
          });
        }
        await still(tx);
        await tx.communityVoiceErasure.updateMany({
          where: { kind: 'image_object', target: { in: copies } },
          data: { completed_at: new Date(), last_error: 'kept: its message was saved' },
        });
        return row;
      }, TRANSACTION);
    } catch (err) {
      // Saved after all: only the answer of the commit was lost.
      const { row } = made;
      const where = { message_id: row?.id };
      if (row && (await this.prisma.coachMessageCard.count({ where }).catch(() => 0))) return row;
      // P2028: the copies took longer than the transaction may last.
      throw codeOf(err) === 'P2028' ? unavailable() : err;
    }
  }

  /**
   * These uploads are taken, perhaps by a first try of this same message that still copies or saves. Its row is not
   * seen yet, but a second row with its message key waits for it: so the row is written once more and taken back. It
   * fails with P2002 when the first try saved the message, and that message is the answer (insertThreadMessage). Else
   * `still` is asked, so a chat that closed meanwhile answers as it does to the first try; and then it is key_used, as
   * for another message with these uploads. A claim comes a moment before its row, so while a claim of the copies is
   * that young the row is written again, after 50, 100, 200 ms and so on.
   */
  private async usedBefore(photos: ChatPhotoInput[], create: Write, still: Still): Promise<never> {
    const target = { in: photos.map((p) => sentImageKey(p.key)) };
    const used = refused('key_used');
    const again = async (tx: Prisma.TransactionClient) => {
      await create(tx, { body: 'Photo' });
      await still(tx);
      throw used;
    };
    for (let wait = 50; ; wait *= 2) {
      const next_attempt_at = { gt: new Date(Date.now() + CLAIM_MS - ROW_AFTER_CLAIM_MS) };
      const where = { kind: 'image_object', target, completed_at: null, next_attempt_at };
      const young = await this.prisma.communityVoiceErasure.count({ where });
      await this.prisma.$transaction(again, TRANSACTION).catch((err) => {
        if (err !== used || !young) throw codeOf(err) === 'P2028' ? unavailable() : err;
      });
      await pause(wait);
    }
  }

  /**
   * Writes the erasure of each copy before the copy is made, due in an hour: whatever stops this send, the 10-minute
   * job erases what it left, as the uploads go when their links die. The message closes the rows and a delete opens
   * them again, so there is one for each copy, ever, and a copy has one maker. False when one is there already. In
   * sorted order, so two sends of the same photos in two orders never wait for each other.
   */
  private async claim(copies: string[]): Promise<boolean> {
    const next_attempt_at = new Date(Date.now() + CLAIM_MS);
    const row = { kind: 'image_object', reason: 'upload_expiry', next_attempt_at };
    try {
      await this.prisma.communityVoiceErasure.createMany({
        data: [...copies].sort().map((target) => ({ ...row, target })),
      });
      return true;
    } catch (err) {
      if (codeOf(err) === 'P2002') return false;
      throw err;
    }
  }

  /**
   * Each key was minted here for this sender in the last 10 minutes. False when one was used: a photo that was sent or
   * deleted, or whose send failed at storage, has its copy in storage or a row in the erasure ledger. An open row
   * counts too: the cron would erase the new copy.
   */
  private async unused(photos: ChatPhotoInput[], senderId: string): Promise<boolean> {
    const keys = photos.map((p) => p.key);
    if (new Set(keys).size < keys.length || !keys.every((k) => isSendableChatKey(k, senderId))) {
      throw refused('key_invalid');
    }
    const target = { in: keys.flatMap((k) => [k, sentImageKey(k)]) };
    const where = { kind: 'image_object', target };
    if (await this.prisma.communityVoiceErasure.count({ where })) return false;
    for (const key of keys) {
      const { state } = await this.store.statObject(sentImageKey(key), senderId);
      if (state === 'present') return false;
      if (state !== 'missing') throw unavailable();
    }
    return true;
  }

  /** The size of a good file. A refused one is erased now, or when its link dies if storage does not answer. */
  private async checkFile(key: string, senderId: string): Promise<number> {
    const { result, size } = await this.store.check(key, senderId);
    if (result === 'ok') return size;
    if (result === 'unavailable') throw unavailable();
    await this.store.removeObjects([key]);
    throw refused(result);
  }

  /** What a person sees of each photo card, by message id. One storage call signs every link; no damaged card. */
  async views(
    rows: readonly { id: string; sender_id: string | null; card: StoredCard }[],
  ): Promise<Map<string, Prisma.JsonObject>> {
    const cards = rows.flatMap(({ id, sender_id, card }) => {
      const read = readPhotoCard(card, sender_id);
      return read && sender_id ? [{ id, ownerId: sender_id, ...read }] : [];
    });
    const expires_at = new Date(Date.now() + IMAGE_READ_TTL_SEC * 1000).toISOString();
    const urls = await this.store.createSignedDownloads(
      cards.flatMap(({ ownerId, photos }) => photos.map(({ key }) => ({ key, ownerId }))),
    );
    return new Map(
      cards.map(({ id, photos, words }) => {
        const seen = photos.map(({ key, width, height }) => {
          return { url: urls.get(key) ?? null, width, height };
        });
        return [id, { photos: seen, expires_at, words }];
      }),
    );
  }

  /**
   * After commit: tries the recorded erasures now; what storage refuses stays open for the 10-minute cron. Never
   * throws: what was saved or refused before it stays the answer.
   */
  async erase(rows: VoiceErasureRow[]): Promise<void> {
    try {
      await attemptVoiceErasures(this.prisma, { images: this.store }, rows, this.logger);
    } catch {
      this.logger.warn('chat photo erasure: left open for the erasure job');
    }
  }
}
