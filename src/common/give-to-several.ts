/**
 * SEVERAL-CLIENTS-BE: one press of a coach that gives a plan to clients picked by hand, the way bulkAssign gives a
 * program: each client on its own, a result for each, and one failure stops nobody else. For a meal plan and a workout.
 */
import { randomUUID } from 'crypto';
import { applyDecorators, type Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/node';
import { ArrayMaxSize, ArrayMinSize, IsArray, Matches } from 'class-validator';
import { describeFailure } from '../observability/log-pii';
import type { PrismaService } from '../prisma.service';

/** The form of a client's id wherever a coach names clients by hand. */
export const CLIENT_ID_RE = /^[0-9a-fA-F-]{8,64}$/;

/** `client_ids`: 1 to 50 ids; doubled ones count once (giveToSeveral). */
export const IsSeveralClients = () =>
  applyDecorators(
    IsArray(),
    ArrayMinSize(1),
    ArrayMaxSize(50),
    Matches(CLIENT_ID_RE, { each: true }),
  );

const REFUSALS = {
  client_not_found: 'This client account no longer exists.',
  not_your_client: 'This person is not on your client list, so nothing was given.',
};
type Refusal = keyof typeof REFUSALS;

export type GiveResult =
  | {
      status: 'assigned' | 'already_assigned';
      assignment_id: string;
      /** Another plan of the client on these days: its name and last day (null: it has none). */
      also_on?: { name: string; ends_on: string | null } | null;
      /** ALREADY-UNTIL-BE: the days of an 'already_assigned' meal plan, first and last (null: it has no end). */
      held?: { starts_on: string; ends_on: string | null };
    }
  | { status: 'failed'; code: Refusal | 'assign_failed'; message: string };

export const refused = (code: Refusal): GiveResult => ({
  status: 'failed',
  code,
  message: REFUSALS[code],
});

const LOCK_NS_GIVE = 0x47495645; // 'GIVE': one press at a time for a (plan, client)

/**
 * Runs `give` for each client in a transaction of its own and tells who was given something. Two presses at once give
 * it once (the lock), and a move to another coach is seen by the checks in `give` or waits until it is through (the row).
 * ALREADY-UNTIL-BE: a wait for either ends after 5 seconds; that client reads 'assign_failed', the next one's turn comes.
 */
export async function giveToSeveral(
  { prisma, logger }: { prisma: PrismaService; logger: Logger },
  planId: string,
  clientIds: string[],
  give: (tx: Prisma.TransactionClient, clientId: string) => Promise<GiveResult>,
  tell: (clientId: string, assignmentId: string) => void,
) {
  const results: Array<{ client_id: string } & GiveResult> = [];
  for (const client_id of new Set(clientIds)) {
    try {
      const result = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_GIVE}::int4, hashtext(${`${planId}:${client_id}`}))`;
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${client_id} FOR SHARE`;
          return give(tx, client_id);
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
      results.push({ client_id, ...result });
      if (result.status === 'assigned') tell(client_id, result.assignment_id);
    } catch (err) {
      const reference = randomUUID();
      const at = `plan=${planId} client=${client_id} reference=${reference}`;
      logger.error(`giveToSeveral: ${at} failed: ${describeFailure(err)} ${(err as Error).message}`);
      Sentry.captureException(err, { tags: { 'give_to_several.reference': reference } });
      const message = `This client was not assigned because of a server problem. Try again, or contact support with reference ${reference}.`;
      results.push({ client_id, status: 'failed', code: 'assign_failed', message });
    }
  }
  const [assigned, already_assigned, failed] = ['assigned', 'already_assigned', 'failed'].map(
    (status) => results.filter((r) => r.status === status).length,
  );
  return { results, summary: { total: results.length, assigned, already_assigned, failed } };
}
