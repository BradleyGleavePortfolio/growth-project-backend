import type { Prisma } from '@prisma/client';
import { AuditAction, type AuditWriteInput } from '../audit/audit.service';

// COACH-ROW-SCRUB-130 (AUD-FIN-FOOD-129 B1): the only client columns the
// timeline, archive and unarchive responses carry. Never the push token, the
// deletion token or the auth id.
export const COACH_CLIENT_ROW = {
  id: true,
  name: true,
  archived_at: true,
} as const satisfies Prisma.UserSelect;

/** The one write that takes a client off the active roster, on the caller's transaction when there is one. */
export const setArchived = (
  db: Pick<Prisma.TransactionClient, 'user'>,
  clientId: string,
  now: Date = new Date(),
) =>
  db.user.update({
    where: { id: clientId },
    data: { archived_at: now },
    select: COACH_CLIENT_ROW,
  });

/** Its audit row, the same from every door. */
export const clientArchivedAudit = (
  actorId: string,
  actorRole: string | undefined,
  clientId: string,
  tenantCoachId: string,
  ctx: Pick<AuditWriteInput, 'ip' | 'userAgent'>,
): AuditWriteInput => ({
  action: AuditAction.COACH_CLIENT_ARCHIVED,
  actorId,
  actorRole: actorRole ?? null,
  targetUserId: clientId,
  targetType: 'user',
  targetId: clientId,
  tenantCoachId,
  ip: ctx.ip ?? null,
  userAgent: ctx.userAgent ?? null,
});
