import { Prisma } from '@prisma/client';
import { shownNow } from '../leaderboard/board-name';
import { personOfBoardRow } from '../leaderboard/board-row-key';
import type { PrismaService } from '../prisma.service';

/**
 * LEADERBOARD-PRIVATE-BE: the one place a block is written, lifted and named,
 * for Community safety (/community/blocks) and Blocked users (/users/blocks).
 *
 * A block made from the board keeps the key of the row and the name the row
 * showed (`board_key`, `board_name`), and both lists show these two. What a
 * block does goes by the pair of people alone.
 */
export interface BoardRow {
  key: string;
  name: string;
}

/**
 * One row for each pair, also when two arrive at once: `isNew` is false when
 * it stands already. `row` is the row of the board it was made from. Made by
 * the user id, a block that stands is listed by the user id from then on (its
 * key stays, so a list opened before still lifts it); made from the board, a
 * block that stands stays as it is.
 */
export async function placeBlock(
  prisma: Pick<PrismaService, 'userBlock'>,
  blockerId: string,
  blockedId: string,
  row?: BoardRow,
): Promise<{ id: string; isNew: boolean }> {
  const pair = { blocker_id: blockerId, blocked_id: blockedId };
  try {
    const { id } = await prisma.userBlock.create({
      data: { ...pair, ...(row ? { board_key: row.key, board_name: row.name } : {}) },
      select: { id: true },
    });
    return { id, isNew: true };
  } catch (err) {
    const stands =
      err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
        ? await prisma.userBlock.findUnique({
            where: { UserBlock_pair_key: pair },
            select: { id: true },
          })
        : null;
    if (!stands) throw err;
    if (!row) await prisma.userBlock.updateMany({ where: pair, data: { board_name: null } });
    return { id: stands.id, isNew: false };
  }
}

/**
 * Lifts the block the caller placed. `askedId` is a user id, or the key of a
 * row of the board: the one the block was made with, or the one the caller
 * reads today. Answers who was behind it, or null when no block stood.
 */
export async function liftBlock(
  prisma: Pick<PrismaService, 'user' | 'userBlock'>,
  blockerId: string,
  askedId: string,
): Promise<string | null> {
  const lift = async (blockedId: string) => {
    const where = { blocker_id: blockerId, blocked_id: blockedId };
    return (await prisma.userBlock.deleteMany({ where })).count > 0 ? blockedId : null;
  };
  const byId = await lift(askedId);
  if (byId) return byId;
  const made = await prisma.userBlock.findFirst({
    where: { blocker_id: blockerId, board_key: askedId.toLowerCase() },
    select: { blocked_id: true },
  });
  const personId = made?.blocked_id ?? (await personOfBoardRow(prisma, blockerId, askedId));
  return personId ? lift(personId) : null;
}

/** How a list of the caller's blocks names one. `today` is the list's own name for the person. */
export function blockAsListed(
  block: { blocked_id: string; board_key: string | null; board_name: string | null },
  today: string,
): { id: string; name: string } {
  return block.board_key && block.board_name
    ? { id: block.board_key, name: shownNow(block.board_name) }
    : { id: block.blocked_id, name: today };
}
