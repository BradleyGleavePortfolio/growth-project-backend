/**
 * HEALTH-WEIGHT-GONE-BE: PUT /v1/wearables/samples/weights, "these are the weights Apple Health
 * has now". The numbers in the names are the ten points of the order. The rows live in memory here;
 * the database itself, row security and two requests at once are in
 * test/rls/weights-replace-rls.spec.ts.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Prisma } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { ROLES_KEY } from '../../src/common/decorators/roles.decorator';
import type { PrismaService } from '../../src/prisma.service';
import {
  _resetRomanContextListeners,
  onRomanContextInvalidate,
} from '../../src/roman/context/roman-context-invalidation';
import { computeDedupKey } from '../../src/wearables/ingestion/dedup.util';
import { WearableSamplesController } from '../../src/wearables/samples/wearable-samples.controller';
import { cast, FakeTable, UniqueViolation } from '../engagement/_fake-db';
import {
  ago,
  DAY,
  type Harness,
  MINUTE,
  openHarness,
  weight,
  type Wire,
} from './weights-replace.harness';

const MAYA = '11111111-1111-4111-8111-111111111111';
const SAM = '22222222-2222-4222-8222-222222222222';
const HEALTH = '33333333-3333-4333-8333-333333333333';
const HEALTH_OLD = '44444444-4444-4444-8444-444444444444';
const SCALE = '55555555-5555-4555-8555-555555555555';
const SAMS_HEALTH = '66666666-6666-4666-8666-666666666666';

type Row = Record<string, unknown>;

class Table extends FakeTable {
  writes = 0;
  /** Runs once, before the next createMany: what another request did in between. */
  before: (() => Promise<void>) | null = null;

  async createMany({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) {
    const before = this.before;
    this.before = null;
    await before?.();
    let count = 0;
    for (const row of data) {
      try {
        await this.create({ data: row });
        count += 1;
      } catch (err) {
        if (!(err instanceof UniqueViolation) || !skipDuplicates) throw err;
      }
    }
    this.writes += count;
    return { count };
  }

  async deleteMany(args: Parameters<FakeTable['deleteMany']>[0] = {}) {
    const out = await super.deleteMany(args);
    this.writes += out.count;
    return out;
  }
}

function makeDb() {
  const wearableSample = new Table([['dedup_key']], () => ({ recorded_at: new Date(0) }));
  const wearableConnection = new Table();
  const wearableInsightCache = new Table();
  const tables = { wearableSample, wearableConnection, wearableInsightCache };
  const all = Object.values(tables);
  const prisma = {
    // Outside a transaction there is only the read of the guard: a write there fails.
    wearableConnection: {
      findMany: (args: Parameters<FakeTable['findMany']>[0]) => wearableConnection.findMany(args),
    },
    // The samples service reads its metric list at start, and goes on without a database.
    wearableMetricDef: {
      findMany: async () => {
        throw new Prisma.PrismaClientInitializationError('no database here', 'test');
      },
    },
    // All or nothing, as the database does it.
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const kept = all.map((t) => t.rows.map((r) => ({ ...r })));
      try {
        return await work({ ...tables, $executeRaw: async () => 0 });
      } catch (err) {
        all.forEach((t, i) => (t.rows = kept[i]));
        throw err;
      }
    },
  };
  return { ...tables, prisma };
}

describe('PUT /v1/wearables/samples/weights', () => {
  const flag = process.env.FEATURE_WEARABLES_INGEST_POST;
  let db: ReturnType<typeof makeDb>;
  let h: Harness;

  const store = (at: Date, value: number, more: Row = {}) => {
    const row = {
      user_id: MAYA,
      connection_id: HEALTH,
      provider: 'APPLE_HEALTHKIT',
      metric: 'BODY_WEIGHT_KG',
      bucket: 'HEALTH_FITNESS',
      value,
      unit: 'kg',
      start_at: at,
      end_at: at,
      ...more,
    };
    const dedup_key = computeDedupKey({
      userId: row.user_id,
      provider: cast(row.provider),
      metric: cast(row.metric),
      startAt: row.start_at,
      endAt: row.end_at,
    });
    return db.wearableSample.create({ data: { ...row, dedup_key } });
  };
  const values = () => db.wearableSample.rows.map((r) => r.value).sort();
  const list = (samples: Wire[], more: Wire = {}): Wire => ({
    connectionId: HEALTH,
    from: ago(30).toISOString(),
    to: ago(0).toISOString(),
    samples,
    ...more,
  });
  const conn = (id: string) => db.wearableConnection.rows.find((r) => r.id === id) as Row;

  beforeEach(async () => {
    process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
    _resetRomanContextListeners();
    db = makeDb();
    const link = (id: string, user_id: string, provider: string, status: string) =>
      db.wearableConnection.create({
        data: { id, user_id, provider, status, last_synced_at: ago(5) },
      });
    await link(HEALTH, MAYA, 'APPLE_HEALTHKIT', 'connected');
    await link(HEALTH_OLD, MAYA, 'APPLE_HEALTHKIT', 'disconnected');
    await link(SCALE, MAYA, 'WITHINGS', 'connected');
    await link(SAMS_HEALTH, SAM, 'APPLE_HEALTHKIT', 'connected');
    for (const [user_id, bucket] of [
      [MAYA, 'HEALTH_FITNESS'],
      [MAYA, 'SLEEP_RECOVERY'],
      [SAM, 'HEALTH_FITNESS'],
    ]) {
      await db.wearableInsightCache.create({ data: { user_id, bucket, expires_at: ago(-1) } });
    }
    const people = [MAYA, SAM];
    h = await openHarness(cast<PrismaService>(db.prisma), async (id) =>
      people.includes(id) ? { id, role: 'student' } : null,
    );
  });
  afterEach(async () => {
    await h.app.close();
    jest.restoreAllMocks();
    if (flag === undefined) delete process.env.FEATURE_WEARABLES_INGEST_POST;
    else process.env.FEATURE_WEARABLES_INGEST_POST = flag;
  });

  describe('1. what the route takes', () => {
    const at = ago(1);
    const one = weight(HEALTH, at, 80);
    const { connectionId: _c, ...noConnection } = list([one]);
    const { to: _t, ...noEnd } = list([one]);
    it.each<[string, unknown]>([
      ['a bare list, as the ingest takes it', [one]],
      ['no connectionId', noConnection],
      ['no end of the window', noEnd],
      ['a day in words', list([one], { from: 'last month' })],
      ['an empty day', list([one], { from: null })],
      ['from equal to to', list([one], { from: at.toISOString(), to: at.toISOString() })],
      ['from after to', list([one], { from: ago(0).toISOString(), to: ago(3).toISOString() })],
      [
        'a window one millisecond over 31 days and 1 hour',
        list([one], { from: new Date(ago(31, 60).getTime() - 1).toISOString() }),
      ],
      [
        'a window that ends more than ten minutes from now',
        list([one], { to: new Date(Date.now() + 11 * MINUTE).toISOString() }),
      ],
      ['251 weights', list(Array.from({ length: 251 }, (_, i) => weight(HEALTH, ago(1, i), 80)))],
      ['a weight before the window', list([weight(HEALTH, ago(30, 1), 80)])],
      ['a weight after the window', list([one], { to: ago(2).toISOString() })],
      ['another provider', list([{ ...one, provider: 'WITHINGS' }])],
      ['another metric', list([{ ...one, metric: 'STEPS' }])],
      ['another connection in a sample', list([{ ...one, connectionId: HEALTH_OLD }])],
      ['an unknown field', list([one], { force: true })],
      ['a person named beside the list', list([one], { userId: SAM })],
      ['an unknown field in a sample', list([{ ...one, force: true }])],
      ['a value that is no number', list([{ ...one, value: '80' }])],
      [
        'one bad weight among good ones',
        list([weight(HEALTH, ago(2), 81), { ...one, value: null }]),
      ],
    ])('1. %s is a 400 and nothing is written', async (_name, body) => {
      await store(ago(3), 79);
      const out = await h.put(MAYA, body);
      expect(out).toMatchObject({ status: 400, body: { error: 'WEARABLE_SAMPLES_QUERY_INVALID' } });
      expect(db.wearableSample.writes).toBe(0);
      expect(values()).toEqual([79]);
    });

    it('1. 250 weights, and one on the first and one on the last instant, are taken', async () => {
      const samples = Array.from({ length: 250 }, (_, i) => weight(HEALTH, ago(1, i), 80));
      const from = String(samples[249].startAt);
      const to = String(samples[0].startAt);
      const out = await h.put(MAYA, list(samples, { from, to }));
      expect(out).toEqual({ status: 200, body: { removed: 0, added: 250, kept: 0 } });
    });

    it('1. a month of 31 days in which the clocks go back is taken', async () => {
      // Midnight to midnight in Los Angeles, over 1 November 2026: 31 days and 1 hour.
      const body = list([weight(HEALTH, new Date('2026-11-01T09:30:00.000Z'), 80)], {
        from: '2026-10-15T07:00:00.000Z',
        to: '2026-11-15T08:00:00.000Z',
      });
      jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-15T08:00:00.000Z'));
      expect((await h.put(MAYA, body)).body).toEqual({ removed: 0, added: 1, kept: 0 });
    });

    it('1. a window that ends a few minutes from now is taken: a phone clock may run ahead', async () => {
      const to = new Date(Date.now() + 9 * MINUTE).toISOString();
      expect((await h.put(MAYA, list([one], { to }))).status).toBe(200);
    });
  });

  it('2. an empty list is a 400 and takes nothing away: reading may be switched off', async () => {
    await store(ago(1), 80);
    const out = await h.put(MAYA, list([]));
    expect(out).toMatchObject({ status: 400, body: { error: 'WEARABLE_SAMPLES_QUERY_INVALID' } });
    expect(values()).toEqual([80]);
  });

  describe('3. the guards of the ingest', () => {
    const body = () => list([weight(HEALTH, ago(1), 80)]);

    it('3. nobody signed in is a 401', async () => {
      expect((await h.put(null, body())).status).toBe(401);
      expect(db.wearableSample.writes).toBe(0);
    });

    it.each([
      ['role', ROLES_KEY, ['student']],
      ['sign-in guard', GUARDS_METADATA, [JwtAuthGuard]],
    ])('3. the route has the %s of the ingest', (_name, key, want) => {
      const { ingestSamples, replaceWeights } = WearableSamplesController.prototype;
      expect(Reflect.getMetadata(key, ingestSamples)).toEqual(want);
      expect(Reflect.getMetadata(key, replaceWeights)).toEqual(want);
    });

    it('3. with the switch off it is the ingest 503, before the body is read', async () => {
      process.env.FEATURE_WEARABLES_INGEST_POST = 'false';
      await store(ago(2), 79);
      for (const b of [body(), { not: 'a list' }]) {
        const out = await h.put(MAYA, b);
        expect(out).toMatchObject({ status: 503, body: { code: 'wearables_ingest_disabled' } });
      }
      expect(values()).toEqual([79]);
    });

    it('3. a sample that names a person is refused with the ingest code', async () => {
      const out = await h.put(MAYA, list([weight(HEALTH, ago(1), 80, { userId: SAM })]));
      expect(out).toMatchObject({
        status: 400,
        body: { code: 'WEARABLES_INGEST_USER_ID_FORBIDDEN' },
      });
      expect(db.wearableSample.writes).toBe(0);
    });

    it.each([
      ['of another client', SAMS_HEALTH, 'connected'],
      ['that does not exist', '77777777-7777-4777-8777-777777777777', 'connected'],
      ['of another provider', SCALE, 'connected'],
      ['that is disconnected', HEALTH_OLD, 'disconnected'],
      ['that has expired', HEALTH_OLD, 'expired'],
      ['that has an error', HEALTH_OLD, 'error'],
    ])('3. a connection %s is a 403 and nothing goes', async (_name, id, status) => {
      if (id === HEALTH_OLD) conn(id).status = status;
      await store(ago(1), 80);
      await store(ago(1), 70, { user_id: SAM, connection_id: SAMS_HEALTH });
      const out = await h.put(MAYA, list([weight(id, ago(2), 81)], { connectionId: id }));
      expect(out).toMatchObject({ status: 403, body: { code: 'wearables_connection_forbidden' } });
      expect(values()).toEqual([70, 80]);
    });
  });

  describe('4. what goes and what stays', () => {
    it('4. a missing weight goes, a changed one is replaced, a new one comes, the rest is not touched', async () => {
      const same = await store(ago(1), 80);
      await store(ago(2), 180);
      await store(ago(3), 82);
      const out = await h.put(
        MAYA,
        list([
          weight(HEALTH, ago(1), 80),
          weight(HEALTH, ago(2), 81),
          weight(HEALTH, ago(4), 83, { sourceRecordId: 'new-one' }),
        ]),
      );
      expect(out.body).toEqual({ removed: 2, added: 2, kept: 1 });
      expect(values()).toEqual([80, 81, 83]);
      // The row that agrees is the same row: id and recorded_at stand.
      expect(db.wearableSample.rows).toContainEqual(same);
      const added = db.wearableSample.rows.find((r) => r.value === 83);
      expect(added).toMatchObject({
        user_id: MAYA,
        connection_id: HEALTH,
        bucket: 'HEALTH_FITNESS',
        unit: 'kg',
        start_at: ago(4),
        source_record_id: 'new-one',
      });
    });

    it('4. a row in the way that hangs on an older connection goes too, and one that agrees stays', async () => {
      await store(ago(2), 180, { connection_id: HEALTH_OLD });
      await store(ago(3), 79, { connection_id: HEALTH_OLD });
      const agrees = await store(ago(4), 78, { connection_id: HEALTH_OLD });
      const out = await h.put(MAYA, list([weight(HEALTH, ago(2), 81), weight(HEALTH, ago(4), 78)]));
      expect(out.body).toEqual({ removed: 2, added: 1, kept: 1 });
      expect(values()).toEqual([78, 81]);
      expect(db.wearableSample.rows).toContainEqual(agrees);
    });

    it.each<[string, Row, Date]>([
      [
        'user_id: the weight of another client',
        { user_id: SAM, connection_id: SAMS_HEALTH },
        ago(2),
      ],
      ['provider: the weight of a scale', { provider: 'WITHINGS', connection_id: SCALE }, ago(2)],
      ['metric: steps', { metric: 'STEPS' }, ago(2)],
      ['metric: body fat', { metric: 'BODY_FAT_PCT' }, ago(2)],
      ['the window: a weight before it', {}, ago(30, 1)],
      ['the window: a weight after it', {}, new Date(ago(0).getTime() + MINUTE)],
    ])('4. %s stays', async (_name, more, at) => {
      const other = await store(at, 55, more);
      await store(ago(2), 180);
      const out = await h.put(MAYA, list([weight(HEALTH, ago(1), 80)]));
      expect(out.body).toEqual({ removed: 1, added: 1, kept: 0 });
      expect(db.wearableSample.rows).toContainEqual(other);
      expect(values()).toEqual([55, 80]);
    });

    it('4. a wrong weight on the first and one on the last instant of the window go', async () => {
      await store(ago(10), 180);
      await store(ago(1), 181);
      const edges = { from: ago(10).toISOString(), to: ago(1).toISOString() };
      const out = await h.put(MAYA, list([weight(HEALTH, ago(5), 80)], edges));
      expect(out.body).toEqual({ removed: 2, added: 1, kept: 0 });
      expect(values()).toEqual([80]);
    });

    it('4. when the adding fails, nothing has gone', async () => {
      await store(ago(2), 79);
      const before = conn(HEALTH).last_synced_at;
      db.wearableSample.before = async () => {
        throw new Error('disk full');
      };
      expect((await h.put(MAYA, list([weight(HEALTH, ago(1), 80)]))).status).toBe(500);
      expect(values()).toEqual([79]);
      expect(conn(HEALTH).last_synced_at).toEqual(before);
    });
  });

  it('5. the same request again answers 0, 0, n and writes no weight', async () => {
    const body = list([weight(HEALTH, ago(1), 80), weight(HEALTH, ago(2), 81.35)]);
    expect((await h.put(MAYA, body)).body).toEqual({ removed: 0, added: 2, kept: 0 });
    const rows = db.wearableSample.rows.map((r) => ({ ...r }));
    db.wearableSample.writes = 0;
    expect((await h.put(MAYA, body)).body).toEqual({ removed: 0, added: 0, kept: 2 });
    expect(db.wearableSample.writes).toBe(0);
    expect(db.wearableSample.rows).toEqual(rows);
  });

  // The database client keeps 16 digits of a number, a weight typed in pounds can have 17.
  it.each([
    ['a digit less than the phone sends is the same weight', 100.062476822, 0, 1],
    ['a gram more is another weight', 100.063476822, 1, 0],
    ['a hundredth of a gram less is another weight', 100.062466822, 1, 0],
  ])('5. stored with %s', async (_name, stored, changed, kept) => {
    await store(ago(1), stored);
    const body = list([weight(HEALTH, ago(1), 220.6 * 0.45359237)]);
    expect((await h.put(MAYA, body)).body).toEqual({ removed: changed, added: changed, kept });
    expect(values()).toEqual([changed ? 220.6 * 0.45359237 : stored]);
  });

  it('5. two weights in one minute from two apps are one row, whichever comes first the next time', async () => {
    const two = [weight(HEALTH, ago(1), 80), weight(HEALTH, ago(1), 80.4)];
    expect((await h.put(MAYA, list(two))).body).toEqual({ removed: 0, added: 1, kept: 0 });
    const again = await h.put(MAYA, list([...two].reverse()));
    expect(again.body).toEqual({ removed: 0, added: 0, kept: 1 });
    expect(values()).toEqual([80]);
  });

  describe('6. the insight memory and the time of the last sync', () => {
    const fresh = (user: string, bucket: string) => {
      const row = db.wearableInsightCache.rows.find(
        (r) => r.user_id === user && r.bucket === bucket,
      );
      return Number(row?.expires_at) > Date.now() + DAY / 2;
    };

    it.each<[string, () => Wire[]]>([
      ['only removed', () => [weight(HEALTH, ago(1), 80)]],
      [
        'only added',
        () => [weight(HEALTH, ago(1), 80), weight(HEALTH, ago(2), 81), weight(HEALTH, ago(3), 82)],
      ],
    ])(
      '6. %s: the memory of this bucket is expired and the sync time moves',
      async (_name, samples) => {
        await store(ago(1), 80);
        await store(ago(2), 81);
        expect((await h.put(MAYA, list(samples()))).status).toBe(200);
        expect(fresh(MAYA, 'HEALTH_FITNESS')).toBe(false);
        expect(fresh(MAYA, 'SLEEP_RECOVERY')).toBe(true);
        expect(fresh(SAM, 'HEALTH_FITNESS')).toBe(true);
        expect(Number(conn(HEALTH).last_synced_at)).toBeGreaterThan(Date.now() - MINUTE);
        expect(conn(HEALTH_OLD).last_synced_at).toEqual(ago(5));
      },
    );

    it('6. nothing changed: only the sync time moves', async () => {
      await store(ago(1), 80);
      expect((await h.put(MAYA, list([weight(HEALTH, ago(1), 80)]))).status).toBe(200);
      expect(fresh(MAYA, 'HEALTH_FITNESS')).toBe(true);
      expect(Number(conn(HEALTH).last_synced_at)).toBeGreaterThan(Date.now() - MINUTE);
    });
  });

  it('7. the shared interceptor makes the memory of Roman fresh for this client, and not after a 400', async () => {
    const told: string[] = [];
    onRomanContextInvalidate((id) => told.push(id));
    await h.put(MAYA, list([]));
    expect(told).toEqual([]);
    expect((await h.put(MAYA, list([weight(HEALTH, ago(1), 80)]))).status).toBe(200);
    expect(told).toEqual([MAYA]);
  });

  it('8. the log has counts and the user id, never a weight and never a time of one', async () => {
    const lines: unknown[] = [];
    const keep = (line: unknown) => void lines.push(line);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(keep);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(keep);
    await store(ago(2), 179.25);
    const body = list([weight(HEALTH, ago(1), 81.75)]);
    await h.put(MAYA, body);
    expect(lines).toContainEqual({
      msg: 'wearables.replace_weights.success',
      user_id: MAYA,
      provider: 'APPLE_HEALTHKIT',
      submitted_count: 1,
      removed_count: 1,
      added_count: 1,
      kept_count: 0,
    });
    // A failure says so too, without what the database quotes back.
    await h.put(MAYA, list([weight(HEALTH, ago(3), 82.25)]));
    db.wearableSample.before = async () => {
      throw new Error(`bad value 81.75 at ${ago(1).toISOString()}`);
    };
    expect((await h.put(MAYA, body)).status).toBe(500);
    const own = lines.filter((l) => JSON.stringify(l).includes('wearables.replace_weights'));
    expect(own).toContainEqual({
      msg: 'wearables.replace_weights.failure',
      user_id: MAYA,
      provider: 'APPLE_HEALTHKIT',
      submitted_count: 1,
      error_code: 'unknown',
    });
    for (const text of ['179.25', '81.75', '82.25', ago(1).toISOString(), ago(2).toISOString()]) {
      expect(JSON.stringify(own)).not.toContain(text);
    }
  });

  it('9. the ingest is as before: it only adds, and skips another value for the same minute', async () => {
    await store(ago(1), 80);
    await store(ago(2), 81);
    const out = await h.send(MAYA, 'POST', '/v1/wearables/samples/ingest', [
      weight(HEALTH, ago(1), 70),
      weight(HEALTH, ago(3), 82),
    ]);
    expect(out).toEqual({ status: 201, body: { inserted: 1, skipped: 1 } });
    expect(values()).toEqual([80, 81, 82]);
  });

  describe('10. another request in the same moment', () => {
    const body = () => list([weight(HEALTH, ago(1), 80), weight(HEALTH, ago(2), 81)]);

    it('10. a wrong value another request put in the way in between does not stand', async () => {
      db.wearableSample.before = async () => {
        await store(ago(1), 180);
      };
      const out = await h.put(MAYA, body());
      expect(out).toEqual({ status: 200, body: { removed: 0, added: 2, kept: 0 } });
      expect(values()).toEqual([80, 81]);
    });

    it.each([
      ['a write conflict', 'P2034', 'write conflict'],
      ['a wait that ran out', 'P2010', 'Code: `55P03`. canceling statement due to lock timeout'],
    ])('10. after %s it begins again', async (_name, code, message) => {
      db.wearableSample.before = async () => {
        throw new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });
      };
      const out = await h.put(MAYA, body());
      expect(out).toEqual({ status: 200, body: { removed: 0, added: 2, kept: 0 } });
    });
  });
});
