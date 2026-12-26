import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient, type Role } from '@prisma/client';
import type { PrismaService } from '../../src/prisma.service';
import { computeDedupKey } from '../../src/wearables/ingestion/dedup.util';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { IngestionService as MainIngestion } from '../../src/wearables/ingestion/ls-main';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { ago, type Harness, openHarness, weight, type Wire } from '../wearables/weights-replace.harness';

const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('LS attacks', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const [maya, sam] = [randomUUID(), randomUUID()];
  const [health, samsHealth, scale] = [randomUUID(), randomUUID(), randomUUID()];
  const flag = process.env.FEATURE_WEARABLES_INGEST_POST;
  let h: Harness;
  const T0 = ago(5).toISOString();

  const list = (samples: unknown, more: Wire = {}): Wire => ({
    connectionId: health,
    from: ago(30).toISOString(),
    to: ago(0).toISOString(),
    samples,
    ...more,
  });
  const store = (at: Date, value: number, user = maya, conn = health, more: Wire = {}) =>
    prisma.wearableSample.create({
      data: {
        user_id: user,
        connection_id: conn,
        provider: 'APPLE_HEALTHKIT',
        metric: 'BODY_WEIGHT_KG',
        bucket: 'HEALTH_FITNESS',
        unit: 'kg',
        start_at: at,
        end_at: at,
        value,
        dedup_key: computeDedupKey({
          userId: user,
          provider: 'APPLE_HEALTHKIT',
          metric: 'BODY_WEIGHT_KG',
          startAt: at,
          endAt: at,
        }),
        ...more,
      },
    });
  const all = (user = maya) =>
    prisma.wearableSample.findMany({ where: { user_id: user }, orderBy: { start_at: 'desc' } });
  const values = async (user = maya) => (await all(user)).map((r) => r.value);

  beforeAll(async () => {
    process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
    for (const id of [maya, sam]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `ls1439-${id}`, name: 'Test user', role: 'student' as Role },
      });
    }
    for (const [id, user_id, provider] of [
      [health, maya, 'APPLE_HEALTHKIT'],
      [samsHealth, sam, 'APPLE_HEALTHKIT'],
      [scale, maya, 'WITHINGS'],
    ] as const) {
      await prisma.wearableConnection.create({
        data: { id, user_id, provider, status: 'connected', external_account_id: id },
      });
    }
    h = await openHarness(cast<PrismaService>(prisma), (id) =>
      prisma.user.findUnique({ where: { id } }),
    );
  });
  beforeEach(async () => {
    await prisma.wearableSample.deleteMany({ where: { user_id: { in: [maya, sam] } } });
    await prisma.wearableConnection.updateMany({
      where: { id: { in: [health, samsHealth] } },
      data: { last_synced_at: new Date(T0) },
    });
  });
  afterAll(async () => {
    await h?.app.close();
    await prisma.$disconnect();
    if (flag === undefined) delete process.env.FEATURE_WEARABLES_INGEST_POST;
    else process.env.FEATURE_WEARABLES_INGEST_POST = flag;
  });

  it('L1 bad windows, odd zones and broken bodies: never a 500, nothing written', async () => {
    await store(ago(1), 80);
    await store(ago(2), 81);
    await store(ago(1), 95, sam, samsHealth);
    const one = weight(health, ago(1), 70);
    const inYears = (y: number) => new Date(Date.now() + y * 365 * 86_400_000).toISOString();
    const bodies: [string, unknown][] = [
      ['turned round', list([one], { from: ago(0).toISOString(), to: ago(30).toISOString() })],
      ['a year', list([one], { from: ago(365).toISOString() })],
      ['future', list([one], { from: ago(1).toISOString(), to: inYears(1) })],
      ['all future', list([one], { from: inYears(1), to: inYears(1.01) })],
      ['year 0', list([one], { from: '0000-01-01T00:00:00Z' })],
      ['30 Feb', list([one], { from: '2026-02-30T00:00:00Z' })],
      ['second 60', list([one], { from: '2026-12-01T23:59:60Z' })],
      ['zone 24', list([one], { from: '2026-12-01T00:00:00+24:00' })],
      ['zone 99', list([one], { from: '2026-12-01T00:00:00+99:99' })],
      ['no zone', list([one], { from: '2026-12-01T00:00:00' })],
      ['day only', list([one], { from: '2026-12-01' })],
      ['number', list([one], { from: Date.now() - 1e9 })],
      ['both unreadable', list([one], { from: 'x', to: 'y' })],
      ['list null', list(null)],
      ['list object', list({ 0: one, length: 1 })],
      ['list of null', list([null])],
      ['list in list', list([[one]])],
      ['list text', list('x')],
      ['start null', list([{ ...one, startAt: null }])],
      ['start true', list([{ ...one, startAt: true }])],
      ['start words', list([{ ...one, startAt: 'x' }])],
      ['start and end words', list([{ ...one, startAt: 'x', endAt: 'y' }])],
      ['start far', list([{ ...one, startAt: 8.7e15, endAt: 8.7e15 }])],
      ['end before start', list([{ ...one, endAt: ago(3).toISOString() }])],
      ['wrong bucket', list([{ ...one, bucket: 'SLEEP_RECOVERY' }])],
      ['value text', list([{ ...one, value: '70' }])],
      ['proto', JSON.parse(`{"__proto__":{"force":1},"samples":[]}`)],
      ['user on top', list([one], { user_id: sam })],
      ['userId on top', list([one], { userId: sam })],
      ['userId in a sample', list([{ ...one, userId: sam }])],
      ['connection of Sam only on top', list([one], { connectionId: samsHealth })],
      ['connection of Sam only in a sample', list([one, { ...one, connectionId: samsHealth }])],
      ['steps in the list', list([one, { ...one, metric: 'STEPS' }])],
      ['251', list(Array.from({ length: 251 }, (_, i) => weight(health, ago(3, i), 70)))],
      ['251 doubled', list(Array.from({ length: 251 }, () => one))],
      ['empty', list([])],
      ['nothing', {}],
      ['bare', [one]],
    ];
    const before = [await all(), await all(sam)];
    const got: string[] = [];
    for (const [name, body] of bodies) {
      const out = await h.put(maya, body);
      if (out.status !== 400) got.push(`${name}: ${out.status}`);
    }
    for (const [name, body, want] of [
      ['Sam all through', list([weight(samsHealth, ago(1), 70)], { connectionId: samsHealth }), 403],
      ['scale', list([{ ...weight(scale, ago(1), 70) }], { connectionId: scale }), 403],
      ['nobody has it', list([weight(maya, ago(1), 70)], { connectionId: maya }), 403],
    ] as const) {
      const out = await h.put(maya, body);
      if (out.status !== want) got.push(`${name}: ${out.status}`);
    }
    const asSam = await h.put(sam, list([one]));
    if (asSam.status !== 403) got.push(`Sam with Maya's: ${asSam.status}`);
    expect(got).toEqual([]);
    expect([await all(), await all(sam)]).toEqual(before);
    const conns = await prisma.wearableConnection.findMany({ where: { id: { in: [health, samsHealth] } } });
    expect(conns.map((c) => c.last_synced_at?.toISOString())).toEqual([T0, T0]);
  });

  it('L2 odd zones that are right mean the same instants', async () => {
    const at = ago(3);
    await store(at, 80);
    await store(new Date(at.getTime() - 1), 70);
    await store(new Date(at.getTime() + 3_600_001), 71);
    const shift = (d: Date, hours: number, zone: string) =>
      new Date(d.getTime() + hours * 3_600_000).toISOString().replace('Z', zone);
    const out = await h.put(
      maya,
      list([weight(health, new Date(at.getTime() + 1000), 82)], {
        from: shift(at, 14, '+14:00'),
        to: shift(new Date(at.getTime() + 3_600_000), -12, '-12:00'),
      }),
    );
    expect(out).toEqual({ status: 200, body: { removed: 1, added: 1, kept: 0 } });
    expect(await values()).toEqual([71, 82, 70]);
  });

  it('L3 a write that fails after the delete: all or nothing', async () => {
    const rows = [await store(ago(1), 80), await store(ago(2), 180)];
    await prisma.wearableInsightCache.deleteMany({ where: { user_id: maya } });
    const out = await h.put(
      maya,
      list([weight(health, ago(1), 80), weight(health, ago(2), 81, { sourceRecordId: 'a\u0000b' })]),
    );
    console.log('L3 status', out.status, JSON.stringify(out.body));
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(await all()).toEqual(rows);
    const conn = await prisma.wearableConnection.findUnique({ where: { id: health } });
    expect(conn?.last_synced_at?.toISOString()).toBe(T0);
    // The next good list goes through: no lock is left behind.
    const next = await h.put(maya, list([weight(health, ago(1), 80), weight(health, ago(2), 81)]));
    expect(next.body).toEqual({ removed: 1, added: 1, kept: 1 });
  });

  it('L4 LATE an old list that arrives after a newer one does not take the right weight away', async () => {
    const old = list([weight(health, ago(1), 80), weight(health, ago(2), 180)]);
    const fresh = list([weight(health, ago(1), 80), weight(health, ago(2), 81)]);
    expect((await h.put(maya, old)).status).toBe(200);
    expect((await h.put(maya, fresh)).status).toBe(200);
    const late = await h.put(maya, old);
    console.log('L4 late', JSON.stringify(late), JSON.stringify(await values()));
    expect(await values()).toEqual([80, 81]);
  });

  it('L5 LATE an old list takes a back-dated weight away that came after it', async () => {
    const old = list([weight(health, ago(1), 80)]);
    const fresh = list([weight(health, ago(1), 80), weight(health, ago(4), 82)]);
    await h.put(maya, old);
    await h.put(maya, fresh);
    const late = await h.put(maya, old);
    console.log('L5 late', JSON.stringify(late), JSON.stringify(await values()));
    expect(await values()).toEqual([80, 82]);
  });

  it('L6 real numbers of a scale come back the same: the second list writes nothing', async () => {
    const samples = Array.from({ length: 200 }, (_, i) =>
      weight(health, new Date(ago(1, i).getTime() + (i % 977)), 40 + Math.random() * 100 * (1 + 2 ** -40)),
    );
    expect((await h.put(maya, list(samples))).body).toEqual({ removed: 0, added: 200, kept: 0 });
    const rows = await all();
    expect((await h.put(maya, list([...samples].reverse()))).body).toEqual({ removed: 0, added: 0, kept: 200 });
    expect((await h.put(maya, list([...samples.slice(0, 50), ...samples]))).body).toEqual({ removed: 0, added: 0, kept: 200 });
    expect(await all()).toEqual(rows);
  });

  it('L7 four lists and two ingests of one client at once, with a list of Sam: no error, no double', async () => {
    const pick = <T>(xs: T[]) => xs.filter(() => Math.random() < 0.6);
    const minutes = [1, 2, 3, 4, 5, 6];
    const bad: string[] = [];
    for (let round = 0; round < 15; round += 1) {
      await prisma.wearableSample.deleteMany({ where: { user_id: { in: [maya, sam] } } });
      const make = (n: number) => {
        const days = pick(minutes);
        return (days.length ? days : [1])
          .sort(() => Math.random() - 0.5)
          .map((d) => weight(health, ago(d), n * 10 + d, Math.random() < 0.5 ? { sourceRecordId: `r${d}` } : {}));
      };
      const lists = [4, 5, 6, 7].map(make);
      const ingests = [8, 9].map(make);
      const out = await Promise.all([
        ...lists.map((l) => h.put(maya, list(l))),
        ...ingests.map((l) => h.send(maya, 'POST', '/v1/wearables/samples/ingest', l)),
        h.put(sam, list([weight(samsHealth, ago(1), 95)], { connectionId: samsHealth })),
      ]);
      const st = out.map((o) => o.status).join();
      if (st !== '200,200,200,200,201,201,200') bad.push(`${round}: ${st}`);
      const rows = await all();
      const starts = rows.map((r) => r.start_at.toISOString());
      if (new Set(starts).size !== starts.length) bad.push(`${round}: double`);
      // The rows that no ingest wrote are of one list only.
      const kinds = new Set(rows.filter((r) => r.value < 80).map((r) => Math.floor(r.value / 10)));
      if (kinds.size > 1) bad.push(`${round}: mixed ${rows.map((r) => r.value).join()}`);
      if ((await values(sam)).join() !== '95') bad.push(`${round}: Sam`);
    }
    expect(bad).toEqual([]);
  });

  it('L8 the ingest answers and stores as main does', async () => {
    const mainSvc = new MainIngestion(cast<PrismaService>(prisma));
    const headSvc = new IngestionService(cast<PrismaService>(prisma));
    const s = (at: Date, value: number, more: Wire = {}) =>
      cast<never>({
        ...weight(health, at, value),
        userId: maya,
        startAt: at,
        endAt: at,
        ...more,
      });
    const steps = { metric: 'STEPS', unit: 'count', endAt: ago(1, -60) };
    const batches = [
      [s(ago(1), 80, { sourceRecordId: 'a', sourceTz: 'Europe/Berlin', rawRef: 'x' }), s(ago(1), 4000, steps)],
      [s(ago(1), 180), s(ago(2), 81), s(ago(2), 82)],
      [s(ago(1, 5), 79, { sourceRecordId: 'a' }), s(ago(1), 78, { sourceRecordId: 'a' })],
      [],
    ];
    const run = async (svc: { ingest: (b: never[]) => Promise<unknown> }) => {
      await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
      const answers = [];
      for (const b of batches) answers.push(await svc.ingest(b));
      const rows = (await all()).map(({ id: _i, recorded_at: _r, ...row }) => JSON.stringify(row)).sort();
      return { answers, rows };
    };
    const a = await run(mainSvc);
    expect(await run(headSvc)).toEqual(a);
    expect(a.rows.length).toBeGreaterThan(2);
  });

  it('L9 row security: as the signed-in role of Sam the same method takes nothing of Maya', async () => {
    await store(ago(1), 80);
    await store(ago(2), 180);
    const under = (who: string) =>
      new IngestionService(
        cast<PrismaService>({
          $transaction: (work: (tx: unknown) => Promise<unknown>, o: object) =>
            prisma.$transaction(async (tx) => {
              await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
              await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
              await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', 'student', true)`);
              return work(tx);
            }, o),
        }),
      );
    const args = {
      userId: maya,
      connectionId: health,
      from: ago(30),
      to: ago(0),
      samples: [cast<never>({ ...weight(health, ago(1), 80), userId: maya, startAt: ago(1), endAt: ago(1) })],
    };
    const tell = (p: Promise<unknown>) =>
      p.then((v) => JSON.stringify(v), (e: Error) => `ERR ${e.message.replace(/\s+/g, ' ').slice(-220)}`);
    console.log('L9 as Sam', await tell(under(sam).replaceWeights(args)));
    expect(await values()).toEqual([80, 180]);
    console.log('L9 as Maya', await tell(under(maya).replaceWeights(args)), JSON.stringify(await values()));
  });

  it('L10 a row that a coach prompt holds on to: what comes back', async () => {
    const held = await store(ago(2), 180);
    await store(ago(1), 80);
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS ls1439_hold (s text REFERENCES "WearableSample"(id) ON DELETE RESTRICT)');
    try {
      await prisma.$executeRawUnsafe('INSERT INTO ls1439_hold VALUES ($1)', held.id);
      const out = await h.put(maya, list([weight(health, ago(1), 80)]));
      console.log('L10', JSON.stringify(out), JSON.stringify(await values()));
      expect(await values()).toEqual([80, 180]);
    } finally {
      await prisma.$executeRawUnsafe('DROP TABLE ls1439_hold');
    }
  });

  it('L11 after a correction the insight of this client and this kind is expired, and of nobody else', async () => {
    const until = new Date(Date.now() + 3_600_000);
    const fill = async () => {
      await prisma.wearableInsightCache.deleteMany({ where: { user_id: { in: [maya, sam] } } });
      for (const user_id of [maya, sam])
        for (const side of ['coach', 'client'])
          for (const bucket of ['HEALTH_FITNESS', 'SLEEP_RECOVERY'] as const)
            await prisma.wearableInsightCache.create({
              data: { user_id, side, bucket, window_days: 14, payload: {}, model_used: 't', prompt_version: 't', expires_at: until },
            });
    };
    const expired = async () =>
      (await prisma.wearableInsightCache.findMany({ where: { user_id: { in: [maya, sam] }, expires_at: { lt: until } } }))
        .map((r) => `${r.user_id === maya ? 'maya' : 'sam'} ${r.side} ${r.bucket}`)
        .sort();
    await fill();
    await store(ago(1), 80);
    await store(ago(2), 180);
    const body = list([weight(health, ago(1), 80)]);
    expect((await h.put(maya, body)).body).toEqual({ removed: 1, added: 0, kept: 1 });
    expect(await expired()).toEqual(['maya client HEALTH_FITNESS', 'maya coach HEALTH_FITNESS']);
    await fill();
    expect((await h.put(maya, body)).body).toEqual({ removed: 0, added: 0, kept: 1 });
    expect(await expired()).toEqual([]);
  });
});
