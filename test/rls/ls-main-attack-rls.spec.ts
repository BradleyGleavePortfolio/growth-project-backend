jest.mock('../../src/packages/package-push.service', () => jest.requireActual('../../src/packages/package-push.service.undo'));
/**
 * LS lens, round 1 on COACH-COUNT-BE: a client who holds the package paid for gets the program the
 * coach sends, also when an earlier purchase of that client has ended. Made-up people, live.
 * An ended one-time purchase keeps `entitlement_active` true (plan-renewal.state.ts, endedPlanWhere):
 * its end is read from `access_expires_at`, and the dispatcher holds its drops for ever (dueWhere).
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('btest-ls-coach-count-be-r1: CI=true but no TEST_DATABASE_URL.');
}
const DAY = 864e5;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

(DB_URL ? describe : describe.skip)('LS round 1: who gets the program that is sent', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const scope = new SubCoachScopeService(prisma);
  const delivery = new ProgramDeliveryService(prisma);
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(stub<never>({}), new ResolverSubCoachScope(scope), delivery),
  ]);
  const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry);
  const cron = new DripDispatcherCron(prisma, registry);
  const K = randomUUID();

  const person = async (role: 'coach' | 'student', id = randomUUID()) => {
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Test person',
        role,
        coach_id: role === 'student' ? K : null,
      },
    });
    return id;
  };
  const newPackage = async () =>
    (await prisma.coachPackage.create({ data: { coach_id: K, name: 'Plan', amount_cents: 10000 } }))
      .id;
  /** A paid one-time purchase whose access ends (or ended) in `ends` days. */
  const buy = async (client: string, package_id: string, ends: number) => {
    const id = randomUUID();
    await prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: client,
        coach_user_id: K,
        package_id,
        amount_cents: 10000,
        billing_type: 'one_time',
        status: 'paid',
        entitlement_active: true,
        access_expires_at: inDays(ends),
        idempotency_key: id,
        stripe_checkout_session_id: `cs_${id}`,
      },
    });
    return id;
  };
  const program = async () => {
    const { id } = await prisma.workoutProgram.create({
      data: { coach_id: K, owner_user_id: K, name: 'Two weeks', weeks: 2, days_per_week: 1 },
    });
    for (const week_index of [0, 1]) {
      await prisma.workoutPlan.create({
        data: {
          coach_id: K,
          name: 'Day',
          type: 'strength',
          program_id: id,
          week_index,
          day_index: 0,
          is_template: true,
        },
      });
    }
    return id;
  };
  const piece = async (package_id: string, asset_id: string) =>
    (
      await prisma.coachPackageContent.create({
        data: {
          package_id,
          asset_type: 'workout_program',
          asset_id,
          cadence_kind: 'immediate',
          cadence_payload: {},
        },
      })
    ).id;
  const audience = { audience: 'active' as const, mode: 'push_existing' as const };
  const count = (pkg: string, content: string) => push.previewPush(K, pkg, content, audience);
  const send = (pkg: string, content: string, fireAt = new Date(), key: string = randomUUID()) =>
    push.pushContentToExistingBuyers(K, pkg, content, { ...audience, fireAt, notify: false }, key);
  const copies = (client_id: string, cloned_from_id: string) =>
    prisma.workoutProgram.count({ where: { client_id, cloned_from_id } });

  beforeAll(() => person('coach', K));
  afterAll(() => prisma.$disconnect());

  it('B1: a client whose first purchase ended and who bought the package again gets the program', async () => {
    const [pkg, master, client] = [await newPackage(), await program(), await person('student')];
    await buy(client, pkg, -7);
    await buy(client, pkg, 60);
    const content = await piece(pkg, master);
    
    expect((await send(pkg, content)).scheduled).toBeGreaterThan(0);
    await cron.runOnce();
    expect(await copies(client, master)).toBe(1);
  });

  it('B1: a second press mends it for that client', async () => {
    const [pkg, master, client] = [await newPackage(), await program(), await person('student')];
    await buy(client, pkg, -7);
    await buy(client, pkg, 60);
    const content = await piece(pkg, master);
    await send(pkg, content);
    await cron.runOnce();
    await send(pkg, content);
    await cron.runOnce();
    expect(await copies(client, master)).toBe(1);
  });

  it('pin: the same two purchases, the live one written first', async () => {
    const [pkg, master, client] = [await newPackage(), await program(), await person('student')];
    await buy(client, pkg, 60);
    await buy(client, pkg, -7);
    const content = await piece(pkg, master);
    await send(pkg, content);
    await cron.runOnce();
    expect(await copies(client, master)).toBe(1);
  });

  it('B1: a program that waits on an ended purchase of another package does not hold it back', async () => {
    const [old, pkg] = [await newPackage(), await newPackage()];
    const [master, client] = [await program(), await person('student')];
    await buy(client, old, -7);
    await send(old, await piece(old, master));
    await cron.runOnce();
    expect(await copies(client, master)).toBe(0); // never comes: the purchase has ended
    await buy(client, pkg, 60);
    const content = await piece(pkg, master);
    
    expect((await send(pkg, content)).scheduled).toBeGreaterThan(0);
    await cron.runOnce();
    expect(await copies(client, master)).toBe(1);
  });

  it('C1: the number the coach reads before a later day is the number that is sent', async () => {
    const [other, pkg] = [await newPackage(), await newPackage()];
    const [master, client] = [await program(), await person('student')];
    await buy(client, other, 90);
    await buy(client, pkg, 90);
    await send(other, await piece(other, master), inDays(20));
    const content = await piece(pkg, master);
    const before = (await count(pkg, content)).count;
    expect((await send(pkg, content, inDays(10))).scheduled).toBe(before);
  });

  it('N: a failure in the middle leaves nothing, and the same key goes through afterwards', async () => {
    const [pkg, master, client] = [await newPackage(), await program(), await person('student')];
    await buy(client, pkg, 60);
    const content = await piece(pkg, master);
    const key = randomUUID();
    const broken = jest
      .spyOn(registry, 'shouldDeferInline')
      .mockRejectedValueOnce(new Error('in the middle'));
    await expect(send(pkg, content, new Date(), key)).rejects.toThrow('in the middle');
    expect(await prisma.scheduledDrop.count({ where: { content_id: content } })).toBe(0);
    broken.mockRestore();
    expect((await send(pkg, content, new Date(), key)).scheduled).toBeGreaterThan(0);
    expect((await send(pkg, content, new Date(), key)).scheduled).toBeGreaterThan(0);
    await cron.runOnce();
    expect(await copies(client, master)).toBe(1);
  });

  it('N: the coach gives it by hand while the delivery is pressed', async () => {
    const seen: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const [pkg, master, client] = [await newPackage(), await program(), await person('student')];
      await buy(client, pkg, 60);
      const content = await piece(pkg, master);
      await Promise.all([
        send(pkg, content),
        delivery.deliver({
          masterProgramId: master,
          tenantCoachId: K,
          actingUserId: K,
          authorKind: 'coach',
          clientId: client,
          startAt: new Date(),
          deliveryKey: `hand:${randomUUID()}`,
          source: 'bulk_assign',
        }),
      ]);
      await cron.runOnce();
      seen.push(await copies(client, master));
    }
    expect(seen).toEqual([1, 1, 1, 1, 1]);
  });
});
