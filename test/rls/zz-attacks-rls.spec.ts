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

  it('attack: two weights in one minute from two apps, both orders', async () => {
    const two = [weight(health, ago(1), 80), weight(health, ago(1), 80.4)];
    expect((await h.put(maya, list(two))).body).toEqual({ removed: 0, added: 1, kept: 0 });
    expect((await h.put(maya, list([...two].reverse()))).body).toEqual({ removed: 0, added: 0, kept: 1 });
    expect(await values()).toEqual([80]);
  });
  it('attack: 31 days over the change of the clocks', async () => {
    const at = new Date('2026-11-01T09:30:00.000Z');
    await store(at, 180);
    await store(new Date('2026-10-15T06:59:59.999Z'), 60);
    await store(new Date('2026-11-15T08:00:00.001Z'), 61);
    const body = list([weight(health, at, 80), weight(health, new Date('2026-11-01T08:30:00.000Z'), 81)], {
      from: '2026-10-15T07:00:00.000Z', to: '2026-11-15T08:00:00.000Z',
    });
    expect((await h.put(maya, body)).body).toEqual({ removed: 1, added: 2, kept: 0 });
    expect(await values()).toEqual([61, 80, 81, 60]);
  });
  it('attack: 251 weights, and a body over 100 KB', async () => {
    await store(ago(2), 79);
    const many = Array.from({ length: 251 }, (_, i) => weight(health, ago(1, i), 80));
    expect((await h.put(maya, list(many))).status).toBe(400);
    const fat = many.slice(0, 250).map((s) => ({ ...s, rawRef: 'x'.repeat(300) }));
    expect((await h.put(maya, list(fat))).status).toBe(500);
    expect(await values()).toEqual([79]);
  });
  it('attack: a wrong weight on the first and on the last instant of the window goes', async () => {
    await store(ago(10), 180); await store(ago(1), 181);
    const out = await h.put(maya, list([weight(health, ago(5), 80)], { from: ago(10).toISOString(), to: ago(1).toISOString() }));
    expect(out.body).toEqual({ removed: 2, added: 1, kept: 0 });
    expect(await values()).toEqual([80]);
  });
  it('attack: the first list of a client with nothing stored, eight at once', async () => {
    const lists = Array.from({ length: 8 }, (_, n) => list([weight(health, ago(1), 60 + n), weight(health, ago(2), 70 + n)]));
    const out = await Promise.all(lists.map((l) => h.put(maya, l)));
    expect(out.map((o) => o.status)).toEqual(Array(8).fill(200));
    const [a, b] = await values();
    expect(b - a).toBe(10);
  });
  it('attack: a corrected weight whose new record comes by the ingest first, in the same moment, 20 times', async () => {
    for (let i = 0; i < 20; i += 1) {
      await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
      await store(ago(1), 180, { source_record_id: 'old' });
      await store(ago(2), 81, { source_record_id: 'same' });
      const now = [weight(health, ago(1), 80, { sourceRecordId: 'new' }), weight(health, ago(2), 81, { sourceRecordId: 'same' })];
      const out = await Promise.all([h.send(maya, 'POST', '/v1/wearables/samples/ingest', [...now].reverse()), h.put(maya, list(now))]);
      expect(out.map((o) => o.status)).toEqual([201, 200]);
      expect(await values()).toEqual([80, 81]);
    }
  });
  it('attack: another client, the coach and a stranger try the route with the connection of Maya', async () => {
    await store(ago(1), 80);
    const codes = [];
    for (const who of [sam, kim, lee, null]) codes.push((await h.put(who, list([weight(health, ago(2), 70)]))).status);
    expect(codes).toEqual([403, 403, 403, 401]);
    expect(await values()).toEqual([80]);
  });
});
