import { createHmac, randomBytes } from 'crypto';
import type { PrismaService } from '../prisma.service';

/**
 * LEADERBOARD-PRIVATE-BE: the key of a row of the board (`userId` in GET
 * /me/leaderboard). Both phone apps key their rows by it, and the newer one
 * sends it back to POST /community/blocks. It is made for one reader, one coach
 * and one person, is the same from read to read, and has the form of a UUID.
 *
 * Keyed as the unsubscribe links are (notifications/digest-links.ts): derived
 * from RECENT_AUTH_SECRET, which production cannot start without. Unset, on a
 * developer's machine: a key of this process.
 */
const KEY_LABEL = 'tgp.leaderboard-row.key.v1';
const processKey = randomBytes(32);

function rowSecret(): Buffer {
  const base = (process.env.RECENT_AUTH_SECRET ?? '').trim();
  return base ? createHmac('sha256', KEY_LABEL).update(base).digest() : processKey;
}

export function boardRowKey(readerId: string, coachId: string, personId: string): string {
  const mac = createHmac('sha256', rowSecret())
    .update(JSON.stringify([readerId, coachId, personId]))
    .digest();
  mac[6] = (mac[6] & 0x0f) | 0x80; // UUID version 8: the maker's own form
  mac[8] = (mac[8] & 0x3f) | 0x80;
  const hex = mac.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * The person behind a key this reader got from the board of the coach they have
 * now, or null. Asked over everyone the coach has, so a key still answers after
 * the person stopped sharing or is in a block with the reader.
 */
export async function personOfBoardRow(
  prisma: Pick<PrismaService, 'user'>,
  readerId: string,
  key: string,
): Promise<string | null> {
  const reader = await prisma.user.findUnique({
    where: { id: readerId },
    select: { coach_id: true },
  });
  const coachId = reader?.coach_id;
  if (!coachId) return null;
  const roster = await prisma.user.findMany({
    where: { coach_id: coachId, deleted_at: null },
    select: { id: true },
  });
  return roster.find((p) => boardRowKey(readerId, coachId, p.id) === key.toLowerCase())?.id ?? null;
}
