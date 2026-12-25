import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { CoachMessage, Prisma } from '@prisma/client';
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
   */
  async save(
    senderId: string,
    photos: ChatPhotoInput[],
    written: string | null,
    create: (
      db: Prisma.TransactionClient,
      more: Pick<Prisma.CoachMessageUncheckedCreateInput, 'body' | 'card'>,
    ) => Promise<CoachMessage>,
  ): Promise<CoachMessage> {
    await this.assertUnused(photos, senderId);
    const snapshot: PhotoCard = { photos: [], words: written !== null };
    // One after the other: each file is read whole.
    for (const { key, width, height } of photos) {
      const size_bytes = await this.checkFile(key, senderId);
      snapshot.photos.push({ key: sentImageKey(key), width, height, size_bytes });
    }
    const body = written ?? (photos.length === 1 ? 'Photo' : `${photos.length} photos`);
    const card = { create: { card_type: PHOTO_CARD_TYPE, snapshot } };
    const copies = snapshot.photos.map((p) => p.key);
    const claimed = await this.claim(copies);
    const made: { row?: CoachMessage } = {};
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const row = (made.row = await create(tx, { body, card }));
          if (!claimed) throw refused('key_used');
          for (const { key } of photos) {
            await this.store.publish(key).catch(() => {
              throw unavailable();
            });
          }
          await tx.communityVoiceErasure.updateMany({
            where: { kind: 'image_object', target: { in: copies } },
            data: { completed_at: new Date(), last_error: 'kept: its message was saved' },
          });
          return row;
        },
        { timeout: 15_000 },
      );
    } catch (err) {
      // Saved after all: only the answer of the commit was lost.
      const { row } = made;
      const where = { message_id: row?.id };
      if (row && (await this.prisma.coachMessageCard.count({ where }).catch(() => 0))) return row;
      // P2028: the copies took longer than the transaction may last.
      throw (err as { code?: string }).code === 'P2028' ? unavailable() : err;
    }
  }

  /**
   * Writes the erasure of each copy before the copy is made, due in an hour: whatever stops this send, the 10-minute
   * job erases what it left, as the uploads go when their links die. The message closes the rows and a delete opens
   * them again, so there is one for each copy, ever, and a copy has one maker. False when one is there already.
   */
  private async claim(copies: string[]): Promise<boolean> {
    const next_attempt_at = new Date(Date.now() + 3_600_000);
    const row = { kind: 'image_object', reason: 'upload_expiry', next_attempt_at };
    try {
      await this.prisma.communityVoiceErasure.createMany({
        data: copies.map((target) => ({ ...row, target })),
      });
      return true;
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return false;
      throw err;
    }
  }

  /**
   * Each key was minted here for this sender in the last 10 minutes, and never used: a photo that was sent or deleted
   * has its copy in storage or a row in the erasure ledger. An open row counts too: the cron would erase the new copy.
   */
  private async assertUnused(photos: ChatPhotoInput[], senderId: string): Promise<void> {
    const keys = photos.map((p) => p.key);
    if (new Set(keys).size < keys.length || !keys.every((k) => isSendableChatKey(k, senderId))) {
      throw refused('key_invalid');
    }
    const target = { in: keys.flatMap((k) => [k, sentImageKey(k)]) };
    const where = { kind: 'image_object', target };
    if (await this.prisma.communityVoiceErasure.count({ where })) throw refused('key_used');
    for (const key of keys) {
      const { state } = await this.store.statObject(sentImageKey(key), senderId);
      if (state !== 'missing') throw state === 'present' ? refused('key_used') : unavailable();
    }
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
