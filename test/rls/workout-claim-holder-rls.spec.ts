/**
 * WORKOUT-CLAIM on the replayed migration chain: a claim is written and given back only by the one who holds it.
 * Kim gives the client Maya (both made up) a bought workout by its key, over two connections; the clock is moved.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('workout-claim-holder-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const later = (minutes: number) => jest.setSystemTime(Date.now() + minutes * 60_000);

(DB_URL ? describe : describe.skip)('the claim of a workout that was bought', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const [KIM, MAYA]: string[] = [randomUUID(), randomUUID()];
  const told: string[] = [];
  const notifications = stub<NotificationsService>({
    createNotification: async () => undefined,
    sendPush: async (p: { user_id: string }) => void told.push(p.user_id),
  });

  /** One connection with its builder. `stand()`: its next write waits for `go`. */
  const side = () => {
    const prisma = new PrismaService({ datasources: { db: { url } } });
    type Write = (work: never) => Promise<unknown>;
    let door: { at: () => void; open: Promise<Error | void> } | null = null;
    let mute = false;
    const write = async (work: never) => {
      const wait = door;
      door = null;
      wait?.at();
      const failure = await wait?.open;
      if (failure) throw failure;
      const done = await (prisma.$transaction as Write).call(prisma, work);
      if (mute) throw new Error('no answer');
      return done;
    };
    const own = new Proxy(prisma, {
      get: (real, name) => (name === '$transaction' ? write : Reflect.get(real, name)),
    });
    const builder = new WorkoutBuilderService(own, undefined, undefined, notifications);
    return {
      prisma,
      give: (plan: string) =>
        builder.assignPlan(
          KIM,
          plan,
          { client_id: MAYA, scheduled_for: '2027-06-07T09:00:00Z' },
          `drip:workout:p=${plan}:c=piece`,
          true,
        ),
      stand: () => {
        let go: (failure?: Error) => void = () => undefined;
        let at = () => undefined as void;
        const there = new Promise<void>((r) => (at = r));
        const open = new Promise<Error | void>((r) => (go = r));
        door = { at, open };
        return { there, go };
      },
      silence: (yes: boolean) => void (mute = yes),
    };
  };
  const [one, two] = [side(), side()];

  const workout = async () =>
    (
      await one.prisma.workoutPlan.create({
        data: { coach_id: KIM, name: 'Legs', type: 'strength' as const },
      })
    ).id;
  /** What Maya has of this workout, and how its claim stands. */
  const now = async (plan: string) => {
    const where = { idempotency_key: `drip:workout:p=${plan}:c=piece` };
    const claims = await one.prisma.workoutBuilderIdempotencyKey.findMany({ where });
    const given = await one.prisma.clientWorkoutAssignment.findMany({
      where: { workout_plan_id: plan, client_id: MAYA },
      select: { id: true, snapshot: { select: { id: true } } },
    });
    return {
      claims: claims.map((c) => c.status),
      answer: (claims[0]?.response_json as { id?: string } | null)?.id,
      given: given.map((g) => g.id),
      copies: given.filter((g) => g.snapshot).length,
    };
  };

  beforeAll(async () => {
    for (const [id, role, coach_id] of [
      [KIM, 'coach', null],
      [MAYA, 'student', KIM],
    ] as const) {
      const email = `holder-${id}@example.com`;
      await one.prisma.user.create({
        data: { id, supabase_id: id, email, name: 'Live person', role, coach_id },
      });
    }
  });
  // The clock alone: every timer, and with them the database client, stays real.
  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: [
        ...(['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'] as const),
        ...(['setImmediate', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'] as const),
      ],
    });
    told.length = 0;
  });
  afterEach(() => void jest.useRealTimers());
  afterAll(() => Promise.all([one.prisma.$disconnect(), two.prisma.$disconnect()]));

  it('is written only by the one who holds it', async () => {
    const plan = await workout();
    const door = one.stand();
    const first = one.give(plan).catch((e: unknown) => e);
    await door.there;
    later(3);
    const given = await two.give(plan);
    door.go();

    expect(await first).toBeInstanceOf(ConflictException);
    expect(await now(plan)).toEqual({
      claims: ['completed'],
      answer: given.id,
      given: [given.id],
      copies: 1,
    });
    expect(told).toEqual([MAYA]);
    expect(await one.give(plan)).toMatchObject({ id: given.id });
  });

  it('is written only by the one who holds it, also while that one is still at work', async () => {
    const plan = await workout();
    const [early, late] = [one.stand(), two.stand()];
    const first = one.give(plan).catch((e: unknown) => e);
    await early.there;
    later(3);
    const second = two.give(plan);
    await late.there;
    early.go();

    expect(await first).toBeInstanceOf(ConflictException);
    expect(await now(plan)).toMatchObject({ claims: ['in_progress'], given: [] });
    late.go();
    const { id } = await second;
    expect(await now(plan)).toEqual({ claims: ['completed'], answer: id, given: [id], copies: 1 });
    expect(told).toEqual([MAYA]);
  });

  it('is given back only by the one who holds it', async () => {
    const plan = await workout();
    const [early, late] = [one.stand(), two.stand()];
    const first = one.give(plan).catch((e: Error) => e.message);
    await early.there;
    later(3);
    const second = two.give(plan);
    await late.there;
    early.go(new Error('refused'));

    expect(await first).toBe('refused');
    // A third try waits its turn.
    await expect(one.give(plan)).rejects.toThrow(ConflictException);
    late.go();
    const { id } = await second;
    expect(await now(plan)).toEqual({ claims: ['completed'], answer: id, given: [id], copies: 1 });
  });

  it('is not given back once it is finished', async () => {
    const plan = await workout();
    one.silence(true);
    await expect(one.give(plan)).rejects.toThrow('no answer');
    one.silence(false);
    const { given } = await now(plan);
    expect(await one.give(plan)).toMatchObject({ id: given[0] });
    expect(await now(plan)).toMatchObject({ claims: ['completed'], given });
  });

  it('pin: is given back by its own holder, and the next try gives the workout', async () => {
    const plan = await workout();
    const door = one.stand();
    const first = one.give(plan).catch((e: Error) => e.message);
    await door.there;
    door.go(new Error('refused'));
    expect(await first).toBe('refused');
    expect(await now(plan)).toMatchObject({ claims: [], given: [] });
    const { id } = await two.give(plan);
    expect(await now(plan)).toEqual({ claims: ['completed'], answer: id, given: [id], copies: 1 });
  });
});
