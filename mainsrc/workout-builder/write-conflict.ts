/** WORKOUT-GONE-BE: two writes of one workout at once, for the autosave and for the explicit Save alike. */
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * True when Postgres ended this write because another one came first. Two Prisma surfaces carry the same conflict:
 *   - P2034 — Prisma's own "write conflict" code, raised inside a TYPED query Prisma manages directly.
 *   - P2010 — "raw query failed", raised inside a `$queryRaw`/`$executeRaw`. The lock of a workout is a raw
 *     `SELECT … FOR UPDATE`, so under Serializable a concurrent committed update surfaces as P2010 whose message
 *     carries the SQLSTATE `40001` (serialization_failure) or, defensively, `40P01` (deadlock_detected).
 */
function isWriteConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return err.code === 'P2034' || (err.code === 'P2010' && /\b(40001|40P01)\b/.test(err.message));
}

/**
 * Coerce a write conflict into a typed ConflictException('autosave_conflict_retry') — never a leaked Prisma error (raw
 * HTTP 500). Any other error is returned unchanged. Mirrors cloneProgramToClient's P2034 posture (MWB-2 R3).
 */
export function coerceSerializationConflict(err: unknown): unknown {
  return isWriteConflict(err) ? new ConflictException('autosave_conflict_retry') : err;
}

/** Runs `write` once more when another write came first; a second loss is the 409 above. */
export async function onceMoreAfterConflict<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (!isWriteConflict(err)) throw err;
  }
  return write().catch((err: unknown) => {
    throw coerceSerializationConflict(err);
  });
}
