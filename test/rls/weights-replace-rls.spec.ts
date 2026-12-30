/**
 * HEALTH-WEIGHT-GONE-BE on a real Postgres with every migration in it: the client Maya, Maya's coach
 * Kim, another client Sam with the coach Lee. Real HTTP, controller, services and row security; only
 * the check of the sign-in token is replaced. The numbers are the points of the order; "A" names an
 * acceptance check. The rules of the body are in test/wearables/weights-replace.spec.ts.
 *
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient, type Role } from '@prisma/client';
import type { PrismaService } from '../../src/prisma.service';
import { computeDedupKey } from '../../src/wearables/ingestion/dedup.util';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import {
  ago,
  type Harness,
  openHarness,
  weight,
  type Wire,
} from '../wearables/weights-replace.harness';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('weights-replace-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('PUT /v1/wearables/samples/weights on Postgres', () => {
  // The runner gives one connection; two requests at once need more, or they only queue.
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const [maya, sam, kim, lee] = Array.from({ length: 4 }, () => randomUUID());
  const [health, healthOld, scale, samsHealth] = Array.from({ length: 4 }, () => randomUUID());
  const roles: Record<string, Role> = {
    [maya]: 'student',
    [sam]: 'student',
    [kim]: 'coach',
    [lee]: 'coach',
  };
  const flag = process.env.FEATURE_WEARABLES_INGEST_POST;
  let h: Harness;

  const list = (samples: Wire[], more: Wire = {}): Wire => ({
    connectionId: health,
    from: ago(30).toISOString(),
    to: ago(0).toISOString(),
    samples,
    ...more,
  });
  const store = async (at: Date, value: number, more: Record<string, unknown> = {}) => {
    const row = {
      user_id: maya,
      connection_id: health,
      provider: 'APPLE_HEALTHKIT' as const,
      metric: 'BODY_WEIGHT_KG' as const,
      bucket: 'HEALTH_FITNESS' as const,
      unit: 'kg',
      start_at: at,
      end_at: at,
      value,
      ...more,
    };
    const dedup_key = computeDedupKey({
      userId: row.user_id,
      provider: row.provider,
      metric: row.metric,
      startAt: row.start_at,
      endAt: row.end_at,
    });
    return prisma.wearableSample.create({ data: { ...row, dedup_key } });
  };
  const rowsOf = (user_id: string) =>
    prisma.wearableSample.findMany({
      where: { user_id, metric: 'BODY_WEIGHT_KG', provider: 'APPLE_HEALTHKIT' },
      orderBy: { start_at: 'desc' },
    });
  /** The Apple Health weights of Maya, newest day first. */
  const values = async () => (await rowsOf(maya)).map((r) => r.value);
  /** What a person reads in the app: the weights of the Health page. */
  const seenBy = async (who: string, clientId?: string) => {
    const q = new URLSearchParams({
      bucket: 'HEALTH_FITNESS',
      metric: 'BODY_WEIGHT_KG',
      from: ago(40).toISOString(),
      to: ago(-1).toISOString(),
      ...(clientId ? { clientId } : {}),
    });
    const out = await h.send(who, 'GET', `/v1/wearables/samples?${q}`);
    if (out.status !== 200) return out.status;
    const [series] = cast<{ samples: { value: number }[] }[]>(out.body.series);
    return series.samples.map((s) => s.value);
  };

  beforeAll(async () => {
    process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
    for (const id of [kim, lee, maya, sam]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `weights-replace-${id}`,
          name: 'Test user',
          role: roles[id],
          coach_id: id === maya ? kim : id === sam ? lee : null,
        },
      });
    }
    const links = [
      { id: health, user_id: maya, provider: 'APPLE_HEALTHKIT', status: 'connected' },
      { id: healthOld, user_id: maya, provider: 'APPLE_HEALTHKIT', status: 'disconnected' },
      { id: scale, user_id: maya, provider: 'WITHINGS', status: 'connected' },
      { id: samsHealth, user_id: sam, provider: 'APPLE_HEALTHKIT', status: 'connected' },
    ] as const;
    for (const data of links) {
      await prisma.wearableConnection.create({ data: { ...data, external_account_id: data.id } });
    }
    h = await openHarness(cast<PrismaService>(prisma), (id) =>
      prisma.user.findUnique({ where: { id } }),
    );
  });
  beforeEach(() => prisma.wearableSample.deleteMany({ where: { user_id: { in: [maya, sam] } } }));
  afterAll(async () => {
    await h?.app.close();
    await prisma.$disconnect();
    if (flag === undefined) delete process.env.FEATURE_WEARABLES_INGEST_POST;
    else process.env.FEATURE_WEARABLES_INGEST_POST = flag;
  });

  it('A1. a weight deleted in Health is gone for Maya and for Kim', async () => {
    const good = await store(ago(1), 80);
    await store(ago(2), 180);
    expect(await seenBy(maya)).toEqual([180, 80]);
    expect(await seenBy(kim, maya)).toEqual([180, 80]);
    const out = await h.put(maya, list([weight(health, ago(1), 80)]));
    expect(out).toEqual({ status: 200, body: { removed: 1, added: 0, kept: 1 } });
    expect(await seenBy(maya)).toEqual([80]);
    expect(await seenBy(kim, maya)).toEqual([80]);
    expect(await seenBy(lee, maya)).toBe(403);
    // Point 4: the row that agrees is the same row.
    expect(await rowsOf(maya)).toEqual([good]);
  });

  it('A2. the right weight for the same minute stands, once, also over an older connection', async () => {
    await store(ago(1), 180);
    await store(ago(2), 181, { connection_id: healthOld });
    const body = list([weight(health, ago(1), 80), weight(health, ago(2), 81)]);
    expect((await h.put(maya, body)).body).toEqual({ removed: 2, added: 2, kept: 0 });
    expect((await h.put(maya, body)).body).toEqual({ removed: 0, added: 0, kept: 2 });
    const rows = await rowsOf(maya);
    expect(rows.map((r) => [r.value, r.connection_id])).toEqual([
      [80, health],
      [81, health],
    ]);
  });

  it('A3. an empty list takes nothing away', async () => {
    await store(ago(1), 80);
    expect((await h.put(maya, list([]))).status).toBe(400);
    expect(await values()).toEqual([80]);
  });

  it('A4. steps, sleep, the weight of a scale, another client and other days are as they were', async () => {
    await store(ago(2), 180);
    const others = [
      await store(ago(2), 4000, { metric: 'STEPS', unit: 'count' }),
      await store(ago(2), 430, {
        metric: 'SLEEP_TOTAL_MIN',
        bucket: 'SLEEP_RECOVERY',
        unit: 'min',
      }),
      await store(ago(2), 80.2, { provider: 'WITHINGS', connection_id: scale }),
      await store(ago(2), 95, { user_id: sam, connection_id: samsHealth }),
      await store(ago(30, 1), 85),
    ];
    const out = await h.put(maya, list([weight(health, ago(1), 80)]));
    expect(out.body).toEqual({ removed: 1, added: 1, kept: 0 });
    for (const row of others) {
      expect(await prisma.wearableSample.findUnique({ where: { id: row.id } })).toEqual(row);
    }
  });

  it('3. the connection of another client and an own disconnected one are a 403, and nothing goes', async () => {
    await store(ago(1), 80);
    await store(ago(1), 95, { user_id: sam, connection_id: samsHealth });
    for (const id of [samsHealth, healthOld]) {
      const out = await h.put(maya, list([weight(id, ago(2), 70)], { connectionId: id }));
      expect(out).toMatchObject({ status: 403, body: { code: 'wearables_connection_forbidden' } });
    }
    expect(await values()).toEqual([80]);
    expect((await rowsOf(sam)).map((r) => r.value)).toEqual([95]);
  });

  it('1. 250 weights in a body just under 100 KB, first and last on the edges of the window', async () => {
    const samples = Array.from({ length: 250 }, (_, i) =>
      weight(health, ago(1, i), 80 + i / 100, { rawRef: 'x'.repeat(145) }),
    );
    const body = list(samples, { from: samples[249].startAt, to: samples[0].startAt });
    const size = Buffer.byteLength(JSON.stringify(body));
    expect(size).toBeGreaterThan(95_000);
    expect(size).toBeLessThan(102_400);
    expect((await h.put(maya, body)).body).toEqual({ removed: 0, added: 250, kept: 0 });
    expect((await h.put(maya, body)).body).toEqual({ removed: 0, added: 0, kept: 250 });
  });

  it.each([
    ['that share a day', [1, 3]],
    ['that share none', [4, 5]],
  ])('10. two lists %s at once, twenty times: no error, and one stands whole', async (_n, days) => {
    const a = [weight(health, ago(1), 80), weight(health, ago(3), 82)];
    const b = days.map((day) => weight(health, ago(day), 70 + day)).reverse();
    for (let i = 0; i < 20; i += 1) {
      await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
      const out = await Promise.all([h.put(maya, list(a)), h.put(maya, list(b))]);
      expect(out.map((o) => o.status)).toEqual([200, 200]);
      expect([[80, 82], days.map((day) => 70 + day)]).toContainEqual(await values());
    }
  });

  it('10. a list beside an ingest, twenty times: no error, no double, the list stands whole', async () => {
    const right = [weight(health, ago(1), 80), weight(health, ago(2), 81)];
    const late = [
      weight(health, ago(2), 181),
      weight(health, ago(3), 82),
      weight(health, ago(1), 180),
    ];
    for (let i = 0; i < 20; i += 1) {
      await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
      const [put, post] = await Promise.all([
        h.put(maya, list(right)),
        h.send(maya, 'POST', '/v1/wearables/samples/ingest', late),
      ]);
      expect([put.status, post.status]).toEqual([200, 201]);
      // The ingest only adds: its own third day stands when it came last.
      expect([
        [80, 81],
        [80, 81, 82],
      ]).toContainEqual(await values());
    }
  });

  it('10. when a list and an ingest wait for each other, the list gives way, begins again and stands', async () => {
    await store(ago(1), 180);
    // Stands for the ingest: it has written one minute, and wants the other one.
    let put: ReturnType<Harness['put']> | undefined;
    let waited = 0;
    await prisma.$transaction(
      async (tx) => {
        const add = (at: Date, value: number) => {
          const id = randomUUID();
          const key = computeDedupKey({
            userId: maya,
            provider: 'APPLE_HEALTHKIT',
            metric: 'BODY_WEIGHT_KG',
            startAt: at,
            endAt: at,
          });
          return tx.$executeRaw`INSERT INTO "WearableSample"
              ("id", "user_id", "connection_id", "provider", "metric", "bucket", "value", "unit",
               "start_at", "end_at", "dedup_key")
            VALUES (${id}, ${maya}, ${health}, 'APPLE_HEALTHKIT', 'BODY_WEIGHT_KG',
              'HEALTH_FITNESS', ${value}, 'kg', ${at}, ${at}, ${key})
            ON CONFLICT DO NOTHING`;
        };
        await add(ago(2), 181);
        put = h.put(maya, list([weight(health, ago(1), 80), weight(health, ago(2), 81)]));
        await new Promise((r) => setTimeout(r, 250));
        const since = Date.now();
        await add(ago(1), 179);
        waited = Date.now() - since;
      },
      { timeout: 9000 },
    );
    expect((await put)?.status).toBe(200);
    // Postgres looks for a deadlock after a second, and may end the ingest: the list is quicker.
    expect(waited).toBeLessThan(600);
    expect(await values()).toEqual([80, 81]);
  });

  it('row security: Kim reads the rows of Maya as the list left them, Lee and Sam read none', async () => {
    await store(ago(1), 180);
    await h.put(maya, list([weight(health, ago(2), 81)]));
    const read = (who: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
        await tx.$executeRawUnsafe(
          `SELECT set_config('app.current_user_role', $1, true)`,
          roles[who],
        );
        const rows = await tx.$queryRaw<{ value: number }[]>`
          SELECT "value" FROM "WearableSample" WHERE "user_id" = ${maya}`;
        return rows.map((r) => r.value);
      });
    expect(await read(maya)).toEqual([81]);
    expect(await read(kim)).toEqual([81]);
    expect(await read(lee)).toEqual([]);
    expect(await read(sam)).toEqual([]);
  });
});
