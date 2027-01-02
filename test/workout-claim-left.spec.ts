import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';

/**
 * WORKOUT-CLAIM: a payment that gives a workout at once claims the gift's key first. A server that stops
 * in the middle leaves the claim behind, and the same payment, sent again, must still deliver: once.
 */
type Claim = {
  id: string;
  status: string;
  created_at: Date;
  updated_at: Date;
  response_json?: unknown;
};
type Where = { id: string; status: string; updated_at: Date | { lt: Date } };
type Window = { where: { snapshot: { created_at: { gte: Date; lt: Date } } } };
const MINUTE = 60_000;

/** `wroteAfter`: the server of before wrote a workout this many seconds after the claim. */
function server(left?: { status: string; minutesAgo: number; wroteAfter?: number }) {
  const state = {
    claim: null as Claim | null,
    given: [] as string[],
    /** The server is gone right after the workout was written. */
    stops: false,
  };
  if (left) {
    const updated_at = new Date(Date.now() - left.minutesAgo * MINUTE);
    state.claim = { id: 'claim', status: left.status, created_at: updated_at, updated_at };
  }
  const written =
    left?.wroteAfter === undefined
      ? null
      : new Date(Date.now() - left.minutesAgo * MINUTE + left.wroteAfter * 1000);
  const meets = ({ id, status, updated_at }: Where) => {
    const { claim } = state;
    if (claim?.id !== id || claim.status !== status) return false;
    return updated_at instanceof Date
      ? claim.updated_at.getTime() === updated_at.getTime()
      : claim.updated_at < updated_at.lt;
  };
  const ledger = {
    create: async ({ data }: { data: { status: string; updated_at: Date } }) => {
      if (state.claim)
        throw new Prisma.PrismaClientKnownRequestError('taken', {
          code: 'P2002',
          clientVersion: 'x',
        });
      state.claim = { id: 'claim', created_at: new Date(), ...data };
      return { ...state.claim };
    },
    findUnique: async () => state.claim && { ...state.claim },
    updateMany: async ({ where, data }: { where: Where; data: Partial<Claim> }) => {
      if (!state.claim || !meets(where)) return { count: 0 };
      state.claim = { ...state.claim, updated_at: new Date(), ...data };
      return { count: 1 };
    },
    deleteMany: async ({ where }: { where: Where }) => {
      if (meets(where)) state.claim = null;
    },
  };
  const tx = {
    workoutBuilderIdempotencyKey: ledger,
    $executeRaw: async () => 1,
    workoutPlan: { findUnique: async () => plan, findUniqueOrThrow: async () => plan },
    clientWorkoutAssignment: {
      create: async () => {
        state.given.push(`day-${state.given.length + 1}`);
        return { id: state.given[state.given.length - 1], client_id: 'client' };
      },
    },
    clientWorkoutAssignmentSnapshot: { findUnique: async () => null, create: async () => ({}) },
  };
  const plan = { id: 'plan', coach_id: 'coach', program_id: null, name: 'Day one', exercises: [] };
  const people = {
    coach: { id: 'coach', role: 'coach' },
    client: { id: 'client', role: 'student', coach_id: 'coach' },
  };
  const prisma = {
    ...tx,
    user: {
      findUnique: async ({ where }: { where: { id: 'coach' | 'client' } }) => people[where.id],
    },
    clientWorkoutAssignment: {
      findMany: async () => [{ client_id: 'client' }],
      findFirst: async ({ where: { snapshot } }: Window) => {
        const { gte, lt } = snapshot.created_at;
        return written && written >= gte && written < lt
          ? { id: 'day-0', client_id: 'client' }
          : null;
      },
    },
    $transaction: async (work: (client: unknown) => Promise<unknown>) => {
      const done = await work(tx);
      if (state.stops) await new Promise(() => undefined);
      return done;
    },
  };
  const builder = new WorkoutBuilderService(prisma as never);
  const pay = () =>
    builder.assignPlan(
      'coach',
      'plan',
      { client_id: 'client', scheduled_for: new Date().toISOString() },
      'drip:workout:p=purchase:c=content',
      true,
    );
  return { state, pay };
}

describe('the claim of a workout that a payment gives', () => {
  it('left by a server that stopped: the payment sent again delivers, once', async () => {
    const { state, pay } = server({ status: 'in_progress', minutesAgo: 3 });
    const both = await Promise.allSettled([pay(), pay()]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(state.given).toEqual(['day-1']);
    expect(state.claim?.status).toBe('completed');
    expect(await pay()).toMatchObject({ id: 'day-1' });
    expect(state.given).toEqual(['day-1']);
  });

  it('left by the server of before, which had written the workout: nothing is given twice', async () => {
    const { state, pay } = server({ status: 'in_progress', minutesAgo: 3, wroteAfter: 1 });
    expect(await pay()).toMatchObject({ id: 'day-0' });
    expect(await pay()).toMatchObject({ id: 'day-0' });
    expect(state.given).toEqual([]);
    expect(state.claim?.status).toBe('completed');
  });

  it('the same workout given on another day does not count as the one that was paid', async () => {
    const { state, pay } = server({ status: 'in_progress', minutesAgo: 3, wroteAfter: -86_400 });
    expect(await pay()).toMatchObject({ id: 'day-1' });
    expect(state.given).toEqual(['day-1']);
  });

  it('a server that stops after the workout was written leaves a finished claim', async () => {
    const { state, pay } = server();
    state.stops = true;
    void pay();
    for (let i = 0; i < 5; i += 1) await new Promise((go) => setImmediate(go));
    state.stops = false;
    expect(await pay()).toMatchObject({ id: 'day-1' });
    expect(state.given).toEqual(['day-1']);
  });

  it('held by a payment that still runs: the second one waits its turn, as before', async () => {
    const { state, pay } = server({ status: 'in_progress', minutesAgo: 1 });
    await expect(pay()).rejects.toThrow(ConflictException);
    expect(state.given).toEqual([]);
  });
});
