// @ts-nocheck
/** LO lens, round 1 of growth-project-backend#1439: never merged. A morning scale on a real Postgres. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../src/prisma.service';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { IngestionService as OldIngestion } from '../../src/wearables/ingestion/lo-old.service';
import type { NormalizedSample } from '../../src/wearables/normalization/normalizer.types';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { ago, type Harness, openHarness, weight, type Wire } from '../wearables/weights-replace.harness';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL) throw new Error('lo-weights-lens: no TEST_DATABASE_URL');
const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
const prisma = new PrismaClient({ datasources: { db: { url } } });
const [maya, kim] = [randomUUID(), randomUUID()];
const [health, scale] = [randomUUID(), randomUUID()];
let h: Harness;

const list = (samples: Wire[], more: Wire = {}): Wire => ({
  connectionId: health,
  from: ago(30).toISOString(),
  to: ago(0).toISOString(),
  samples,
  ...more,
});
const ingest = (samples: Wire[]) => h.send(maya, 'POST', '/v1/wearables/samples/ingest', samples);
const rows = () =>
  prisma.wearableSample.findMany({
    where: { user_id: maya, metric: 'BODY_WEIGHT_KG', provider: 'APPLE_HEALTHKIT' },
    orderBy: { start_at: 'desc' },
  });
const values = async () => (await rows()).map((r) => r.value);
const seen = async (who: string, granularity: 'raw' | 'day') => {
  const q = new URLSearchParams({
    bucket: 'HEALTH_FITNESS',
    metric: 'BODY_WEIGHT_KG',
    from: ago(40).toISOString(),
    to: ago(-1).toISOString(),
    granularity,
    ...(who === kim ? { clientId: maya } : {}),
  });
  const out = await h.send(who, 'GET', `/v1/wearables/samples?${q}`);
  expect(out.status).toBe(200);
  const [s] = cast<{ samples: { value: number }[]; buckets?: { agg: number }[] }[]>(out.body.series);
  return granularity === 'raw' ? s.samples.map((x) => x.value) : (s.buckets ?? []).map((x) => x.agg);
};
/** What the phone's reader hands over: start inside [since, until), the end left out. */
const read = (all: Wire[], since: Date, until: Date) =>
  all.filter((s) => {
    const at = Date.parse(String(s.startAt));
    return at >= since.getTime() && at < until.getTime();
  });

beforeAll(async () => {
  process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
  for (const id of [kim, maya]) {
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `lo-weights-${id}`,
        name: 'Test user',
        role: id === kim ? 'coach' : 'student',
        coach_id: id === maya ? kim : null,
      },
    });
  }
  for (const [id, provider] of [
    [health, 'APPLE_HEALTHKIT'],
    [scale, 'WITHINGS'],
  ] as const) {
    await prisma.wearableConnection.create({
      data: { id, user_id: maya, provider, status: 'connected', external_account_id: id },
    });
  }
  h = await openHarness(cast<PrismaService>(prisma), (id) => prisma.user.findUnique({ where: { id } }));
});
beforeEach(() => prisma.wearableSample.deleteMany({ where: { user_id: maya } }));
afterAll(async () => {
  await h?.app.close();
  await prisma.$disconnect();
});

const mornings = (from = 1, to = 29) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    weight(health, ago(from + i), 80 + (from + i) / 10, { sourceRecordId: `rec-${from + i}`, sourceTz: 'America/Los_Angeles' }),
  );

it('L1 a month of mornings, two wrong ones deleted: list and day graph are right at once for client and coach', async () => {
  const right = mornings();
  const wrong = [weight(health, ago(3, -5), 180, { sourceRecordId: 'w1' }), weight(health, ago(10, -5), 15, { sourceRecordId: 'w2' })];
  await prisma.weightLog.create({ data: { user_id: maya, date: ago(3), weight_lbs: 397 } });
  await prisma.wearableInsightCache.deleteMany({ where: { user_id: maya } });
  expect((await ingest(right)).status).toBe(201);
  const before = { raw: await seen(maya, 'raw'), day: await seen(maya, 'day') };
  expect((await ingest(wrong)).status).toBe(201);
  expect(await seen(kim, 'day')).not.toEqual(before.day);
  const stood = (await rows()).filter((r) => r.value < 100 && r.value > 50);
  expect((await h.put(maya, list(right))).body).toEqual({ removed: 2, added: 0, kept: 29 });
  for (const who of [maya, kim]) {
    expect(await seen(who, 'raw')).toEqual(before.raw);
    expect(await seen(who, 'day')).toEqual(before.day);
  }
  expect(await rows()).toEqual(stood);
  expect(await prisma.weightLog.findMany({ where: { user_id: maya } })).toHaveLength(1);
});

it('L2 on a trip: the same weights with another zone and an offset in the time change nothing', async () => {
  await h.put(maya, list(mornings()));
  const before = await rows();
  const trip = mornings().map((s) => ({
    ...s,
    sourceTz: 'Asia/Tokyo',
    startAt: new Date(Date.parse(String(s.startAt)) + 9 * 3_600_000).toISOString().replace('Z', '+0900'),
    endAt: new Date(Date.parse(String(s.endAt)) + 9 * 3_600_000).toISOString().replace('Z', '+0900'),
  }));
  const out = await h.put(maya, list(trip));
  expect(out).toEqual({ status: 200, body: { removed: 0, added: 0, kept: 29 } });
  expect(await rows()).toEqual(before);
});

it('L3 a week off: seven new ones come, an older deleted one goes', async () => {
  await ingest(mornings(8, 29));
  const now = mornings(1, 29).filter((s) => s.sourceRecordId !== 'rec-20');
  expect((await h.put(maya, list(now))).body).toEqual({ removed: 1, added: 7, kept: 21 });
});

it('L4 a gram more in the same minute stands; two apps in one instant: the one left stands when the other is deleted', async () => {
  await h.put(maya, list([weight(health, ago(1), 80)]));
  expect((await h.put(maya, list([weight(health, ago(1), 80.001)]))).body).toEqual({ removed: 1, added: 1, kept: 0 });
  expect(await values()).toEqual([80.001]);
  expect((await h.put(maya, list([weight(health, ago(1), 80.001), weight(health, ago(1), 80.4)]))).body.kept).toBe(1);
  expect((await h.put(maya, list([weight(health, ago(1), 80.4)]))).body).toEqual({ removed: 1, added: 1, kept: 0 });
  expect(await values()).toEqual([80.4]);
});

it('L5 no permission and lists cut short in the body: empty, missing, null, half a text; nothing goes', async () => {
  await h.put(maya, list(mornings()));
  const before = await rows();
  const { samples: _s, ...none } = list([]);
  for (const body of [list([]), none, { ...none, samples: null }, { ...none, samples: {} }, null, []]) {
    expect((await h.put(maya, body)).status).toBe(400);
  }
  const text = JSON.stringify(list(mornings(1, 5)));
  for (const cut of [text.slice(0, text.length - 1), text.slice(0, text.length / 2), '']) {
    const res = await fetch(`${await h.app.getUrl()}/v1/wearables/samples/weights`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': maya },
      body: cut,
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  }
  expect(await rows()).toEqual(before);
});

it('L6 where the code of a 400 stands: in error, not in code', async () => {
  const { body } = await h.put(maya, list([]));
  expect(body.error).toBe('WEARABLE_SAMPLES_QUERY_INVALID');
  expect(body.code).toBeUndefined();
});

it('L7 PROVES a late list: read before a scale handed its weight over, it arrives last and takes the true weight away until the next list', async () => {
  const early = list(mornings(1, 5));
  const newest = list([...mornings(1, 5), weight(health, ago(0, 30), 80.05)]);
  expect((await h.put(maya, newest)).body).toEqual({ removed: 0, added: 6, kept: 0 });
  expect((await h.put(maya, early)).body).toEqual({ removed: 1, added: 0, kept: 5 });
  expect(await values()).not.toContain(80.05);
  expect((await h.put(maya, newest)).body).toEqual({ removed: 0, added: 1, kept: 5 });
});

it('L8 a list from a week ago leaves what is newer than its end', async () => {
  await h.put(maya, list(mornings()));
  const old = list(mornings(8, 29), { to: ago(7, 1).toISOString() });
  expect((await h.put(maya, old)).body).toEqual({ removed: 0, added: 0, kept: 22 });
  expect(await values()).toHaveLength(29);
});

it('L9 PROVES a new phone whose Health holds one weight so far: the month goes, and comes back with the full list', async () => {
  await h.put(maya, list(mornings()));
  expect((await h.put(maya, list(mornings(1, 1)))).body).toEqual({ removed: 28, added: 0, kept: 1 });
  expect(await seen(kim, 'raw')).toEqual([80.1]);
  expect((await h.put(maya, list(mornings()))).body).toEqual({ removed: 0, added: 28, kept: 1 });
});

it('L10 PROVES the seam: windows read as the phone reads them, end left out, take the weight on the seam away and bring it back, each time', async () => {
  const all = [weight(health, ago(20), 81), weight(health, ago(15), 82), weight(health, ago(5), 83)];
  const [a, b, c] = [ago(30), ago(15), ago(0)];
  const send = (since: Date, until: Date) =>
    h.put(maya, list(read(all, since, until), { from: since.toISOString(), to: until.toISOString() }));
  await ingest(all);
  for (let i = 0; i < 2; i += 1) {
    expect((await send(a, b)).body).toEqual({ removed: 1, added: 0, kept: 1 });
    expect(await values()).toEqual([83, 81]);
    expect((await send(b, c)).body).toEqual({ removed: 0, added: 1, kept: 1 });
    expect(await values()).toEqual([83, 82, 81]);
  }
  // The newest window first: the weight on the seam stays away.
  await send(b, c);
  await send(a, b);
  expect(await values()).toEqual([83, 81]);
  // The cure: the end one millisecond earlier.
  await send(b, c);
  const cure = list(read(all, a, b), { from: a.toISOString(), to: new Date(b.getTime() - 1).toISOString() });
  expect((await h.put(maya, cure)).body).toEqual({ removed: 0, added: 0, kept: 1 });
  expect(await values()).toEqual([83, 82, 81]);
});

it('L11 the same list twice at once, and beside an ingest of the same records, twenty times each', async () => {
  const body = list([...mornings(1, 6)].reverse());
  for (let i = 0; i < 20; i += 1) {
    await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
    const out = await Promise.all([h.put(maya, body), h.put(maya, body)]);
    expect(out.map((o) => o.status)).toEqual([200, 200]);
    expect(Number(out[0].body.added) + Number(out[1].body.added)).toBe(6);
    const [p, q] = await Promise.all([h.put(maya, body), ingest(mornings(1, 6))]);
    expect([p.status, q.status]).toEqual([200, 201]);
    expect(await values()).toEqual(mornings(1, 6).map((s) => s.value));
  }
});

describe('L12 the ingest is as before', () => {
  const at = new Date('2026-12-20T07:00:00.000Z');
  const one = (more: Partial<NormalizedSample> = {}): NormalizedSample => ({
    userId: maya,
    connectionId: health,
    provider: 'APPLE_HEALTHKIT',
    metric: 'BODY_WEIGHT_KG',
    bucket: 'HEALTH_FITNESS',
    value: 80,
    unit: 'kg',
    startAt: at,
    endAt: at,
    ...more,
  });
  const later = new Date(at.getTime() + 60_000);
  const batches: [string, NormalizedSample[]][] = [
    ['one plain', [one()]],
    ['all fields', [one({ sourceTz: 'Asia/Tokyo', sourceRecordId: 'r', rawRef: 'x' })]],
    ['null and empty fields', [one({ sourceTz: null, sourceRecordId: '', rawRef: null })]],
    ['doubles, other kinds, two spans', [
      one({ sourceRecordId: 'r' }),
      one({ value: 81 }),
      one({ sourceRecordId: 'r', startAt: later, endAt: later }),
      one({ metric: 'STEPS', unit: 'count', value: 10 }),
      one({ metric: 'SLEEP_TOTAL_MIN', bucket: 'SLEEP_RECOVERY', unit: 'min', endAt: later }),
    ]],
    ['none', []],
    ['a bad one', [one(), one({ value: NaN })]],
  ];
  it.each(batches)('L12 %s: the same calls and the same answer, and the same rows', async (_n, samples) => {
    const run = async (Service: typeof OldIngestion | typeof IngestionService) => {
      const calls: unknown[] = [];
      const model = (name: string) =>
        new Proxy({}, { get: (_t, method) => async (args: unknown) => (calls.push([name, method, args]), { count: 1 }) });
      const tx = new Proxy({}, { get: (_t, name) => model(String(name)) });
      const db = { $transaction: async (work: (t: unknown) => unknown, o: unknown) => (calls.push(o), work(tx)) };
      const answer = await new Service(cast<PrismaService>(db)).ingest(samples).catch((e: Error) => e.message);
      await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
      const live = new Service(cast<PrismaService>(prisma));
      const twice = [
        await live.ingest(samples).catch((e: Error) => e.message),
        await live.ingest(samples).catch((e: Error) => e.message),
      ];
      const stored = await prisma.wearableSample.findMany({ where: { user_id: maya }, orderBy: { dedup_key: 'asc' } });
      const text = JSON.stringify([calls, answer, twice, stored.map(({ id: _i, recorded_at: _r, ...r }) => r)]);
      return text.replace(/"(last_synced_at|expires_at)":"[^"]*"/g, '"$1":"now"');
    };
    const [before, after] = [await run(OldIngestion), await run(IngestionService)];
    expect(before.length).toBeGreaterThan(10);
    expect(after).toBe(before);
  });
});

it('F1 (not this change) an ingest of a record that a coach prompt names as its source', async () => {
  const hrv = weight(health, ago(1), 55, { metric: 'HRV_MS', bucket: 'SLEEP_RECOVERY', unit: 'ms', sourceRecordId: 'hrv-1' });
  const first = await ingest([hrv]);
  expect(first).toEqual({ status: 201, body: { inserted: 1, skipped: 0 } });
  const again = await ingest([hrv]);
  expect(again).toEqual({ status: 201, body: { inserted: 1, skipped: 0 } });
  const sample = await prisma.wearableSample.findFirstOrThrow({ where: { user_id: maya, metric: 'HRV_MS' } });
  const space = await prisma.communityWorkspace.create({ data: { coach_id: kim, name: 'Kim', slug: `lo-${kim}` } });
  await prisma.communityWearablePrompt.create({
    data: {
      workspaceId: space.id,
      coachId: kim,
      clientId: maya,
      metricKey: 'HRV_MS',
      promptText: 'text',
      sources: { create: [{ sampleId: sample.id, metricKey: 'HRV_MS', observedValue: 55 }] },
    },
  });
  // The next refresh of the phone sends the last day again, with a new weight in the same request.
  const blocked = await ingest([hrv, weight(health, ago(0, 5), 80)]);
  expect(blocked.status).toBe(500);
  expect(await values()).toEqual([]);
  expect((await h.put(maya, list([weight(health, ago(0, 5), 80)]))).status).toBe(200);
  await prisma.communityWearablePrompt.deleteMany({ where: { clientId: maya } });
});
