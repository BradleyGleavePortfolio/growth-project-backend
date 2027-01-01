/** LS-SMALL-TWO: blocks, a coach's files and a send to buyers through the real services on a migrated database. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { CoachMediaService } from '../../src/coach-media/coach-media.service';
import { CoachMediaController } from '../../src/coach-media/coach-media.controller';
import { PackagesService } from '../../src/packages/packages.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { MediaAssetResolver } from '../../src/packages/asset-resolvers/media-asset.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => undefined) }) as never;

(DB_URL ? describe : describe.skip)('LS-SMALL-TWO live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } } } as never);
  // K coaches; AS assists K (seat, S delegated); L is another coach. S, T clients of K; G left K for L;
  // D deleted; M moved to AS directly; Z is L's client; O is nobody.
  const [K, AS, L, S, T, G, D, M, Z, O] = Array.from({ length: 10 }, () => randomUUID());
  const [PK, C, V] = [randomUUID(), randomUUID(), randomUUID()];
  const scope = new SubCoachScopeService(prisma);
  const packages = new PackagesService(prisma, scope);
  const resolvers = [new MediaAssetResolver(prisma, new ResolverSubCoachScope(scope))];
  const push = new PackagePushService(prisma, packages, new AssignableAssetResolverRegistry(resolvers as never));
  const safety = new MessagesSafetyService(prisma, quiet, { capture: () => undefined } as never);
  const media = new CoachMediaController(new CoachMediaService(prisma as never, { isConfigured: () => true } as never, quiet, scope, { get: () => undefined } as never));
  const req = (id: string) => ({ user: { id } }) as never;
  const block = (a: string, b: string) => safety.blockUser(a, b).then(() => 'ok', (e: any) => `${e.status ?? e} ${JSON.stringify(e.response ?? '')}`);

  beforeAll(async () => {
    const people: Array<[string, string, string | null]> = [[K, 'coach', null], [L, 'coach', null], [AS, 'coach', K], [S, 'student', K], [T, 'student', K],
      [G, 'student', L], [D, 'student', K], [M, 'student', AS], [Z, 'student', L], [O, 'student', null]];
    for (const [id, role, coach_id] of people)
      await prisma.user.create({ data: { id, supabase_id: id, email: `lsst-${id}`, name: 'Live person', role, coach_id, ...(id === D ? { deleted_at: new Date() } : {}) } as never });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: AS } as never });
    await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: AS, client_id: S } });
    await prisma.coachMessage.create({ data: { coach_id: K, client_id: G, sender_id: AS, body: 'Hi' } });
    await prisma.coachMediaAsset.create({ data: { id: V, coach_id: K, kind: 'pdf', title: 'Guide', status: 'ready', provider: 'supabase', storage_key: `k/${V}`, byte_size: BigInt(3_000_000_000) } as never });
    await prisma.coachPackage.create({ data: { id: PK, coach_id: K, name: 'Plan', amount_cents: 10000, published_at: new Date() } });
    await prisma.coachPackageContent.create({ data: { id: C, package_id: PK, asset_type: 'pdf', asset_id: V, cadence_kind: 'immediate', cadence_payload: {} } as never });
    for (const c of [S, T, G, D, M])
      await prisma.clientPurchase.create({ data: { id: `buy-${c}`, client_user_id: c, coach_user_id: K, package_id: PK, amount_cents: 10000, entitlement_active: true, status: 'paid', idempotency_key: `i-${c}`, stripe_checkout_session_id: `cs_${c}` } });
  });
  afterAll(() => prisma.$disconnect());

  it('a block: who may, who may not, two taps at once', async () => {
    const refused = '404 {"error":"USER_NOT_FOUND"}';
    expect(await Promise.all([block(S, K), block(S, K)])).toEqual(['ok', 'ok']);
    expect(await prisma.userBlock.count({ where: { blocker_id: S, blocked_id: K } })).toBe(1);
    for (const [a, b] of [[K, S], [S, AS], [AS, S], [G, AS], [G, K], [K, G], [AS, K], [K, AS], [M, AS]]) expect([a, b, await block(a, b)]).toEqual([a, b, 'ok']);
    for (const [a, b] of [[S, L], [L, S], [T, AS], [Z, K], [O, K], [K, O], [S, O], [T, S], [S, randomUUID()]]) expect([a, b, await block(a, b)]).toEqual([a, b, refused]);
    await safety.unblockUser(S, K);
    expect(await prisma.userBlock.count({ where: { blocker_id: S, blocked_id: K } })).toBe(0);
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [K, S, AS, G, M] } } });
  });

  it('files: the size is a number, for the head and the assistant; not for another coach', async () => {
    for (const who of [K, AS]) {
      const list = JSON.parse(JSON.stringify(await media.list(req(who), 'pdf')));
      expect(list.media[0]).toMatchObject({ id: V, byte_size: 3_000_000_000 });
      expect(JSON.parse(JSON.stringify(await media.getOne(req(who), V)))).toMatchObject({ byte_size: 3_000_000_000 });
      expect(JSON.parse(JSON.stringify(await media.patch(req(who), V, { title: 'Guide 2' })))).toMatchObject({ title: 'Guide 2' });
    }
    await expect(media.getOne(req(L), V)).rejects.toMatchObject({ status: 404 });
  });

  it('a send: the count before is the number after, those who left get nothing and hold up nobody', async () => {
    const how = { audience: 'all', mode: 'push_existing' } as const;
    await expect(push.previewPush(K, PK, C, how)).resolves.toMatchObject({ count: 2 });
    const cohort = { audience: 'cohort', mode: 'push_existing', cohortPurchaseIds: [`buy-${G}`] } as const;
    await expect(push.previewPush(K, PK, C, cohort)).resolves.toMatchObject({ count: 0 });
    await expect(push.previewPush(L, PK, C, how)).rejects.toMatchObject({ status: 404 });
    const press = { ...how, fireAt: new Date(), notify: false };
    const key = randomUUID();
    const first = await push.pushContentToExistingBuyers(K, PK, C, press, key);
    expect(first).toEqual({ scheduled: 2, skipped: 0, already_on_program: 0 });
    await expect(push.pushContentToExistingBuyers(K, PK, C, press, key)).resolves.toEqual(first);
    const drops = await prisma.scheduledDrop.findMany({ where: { content_id: C }, select: { client_purchase_id: true, status: true } });
    expect(drops.map((d) => [d.client_purchase_id, d.status]).sort()).toEqual([[`buy-${S}`, 'fired'], [`buy-${T}`, 'fired']].sort());
    expect(await prisma.clientAssetGrant.count({ where: { media_asset_id: V } })).toBe(2);
  });
});
