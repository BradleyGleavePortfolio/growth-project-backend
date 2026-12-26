/**
 * HEALTH-RESEND-BE on a real Postgres with every migration in it: the phone of Maya sends a health
 * record again that a prompt of Maya's coach Kim names. The database refuses to delete such a
 * sample (community_wearable_prompt_sources, ON DELETE RESTRICT). Real HTTP, controller, services
 * and row security; only the check of the sign-in token is replaced. The numbers are the points of
 * the order.
 *
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type ExecutionContext, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient, type Role } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { WearablePromptsRepository } from '../../src/community/wearable-prompts/wearable-prompts.repository';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { WearableSamplesController } from '../../src/wearables/samples/wearable-samples.controller';
import { WearableSamplesService } from '../../src/wearables/samples/wearable-samples.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('health-resend-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Metric = 'HRV_MS' | 'SLEEP_TOTAL_MIN' | 'BODY_WEIGHT_KG';
const HOUR = 3_600_000;
const NIGHT = new Date('2026-12-20T06:00:00.000Z').getTime();
const at = (hours: number) => new Date(NIGHT + hours * HOUR).toISOString();

(DB_URL ? describe : describe.skip)('POST ingest: a record that a coach prompt names', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = cast<PrismaService>(prisma);
  const prompts = new WearablePromptsRepository(db);
  const [maya, sam, kim, lee, workspace, health] = Array.from({ length: 6 }, () => randomUUID());
  const roles: Record<string, Role> = {
    [maya]: 'student',
    [sam]: 'student',
    [kim]: 'coach',
    [lee]: 'coach',
  };
  const flag = process.env.FEATURE_WEARABLES_INGEST_POST;
  let app: INestApplication;
  let url: string;

  /** One sample as the phone sends it: from, to (hours after the start of the night), value. */
  const sample = (id: string, metric: Metric, from: number, to: number, value: number) => ({
    connectionId: health,
    provider: 'APPLE_HEALTHKIT',
    metric,
    bucket: metric === 'BODY_WEIGHT_KG' ? 'HEALTH_FITNESS' : 'SLEEP_RECOVERY',
    value,
    unit: metric === 'BODY_WEIGHT_KG' ? 'kg' : metric === 'HRV_MS' ? 'ms' : 'min',
    startAt: at(from),
    endAt: at(to),
    sourceRecordId: id,
  });
  const ingest = async (...samples: ReturnType<typeof sample>[]) => {
    const res = await fetch(`${url}/v1/wearables/samples/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(samples),
    });
    const { inserted, skipped } = await res.json();
    return [res.status, inserted, skipped];
  };
  const stored = async (metric: Metric) => {
    const rows = await prisma.wearableSample.findMany({
      where: { user_id: maya, metric },
      orderBy: { start_at: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      record: r.source_record_id,
      from: (r.start_at.getTime() - NIGHT) / HOUR,
      to: (r.end_at.getTime() - NIGHT) / HOUR,
      value: r.value,
    }));
  };
  /** Kim's prompt over these samples, made by the real repository. */
  const promptOver = (metric: Metric, samples: { id: string; value: number }[]) =>
    prompts.createPromptWithSources({
      workspaceId: workspace,
      coachId: kim,
      clientId: maya,
      metricKey: metric,
      promptText: 'Maya slept less this week.',
      sources: samples.map((s) => ({ sampleId: s.id, metricKey: metric, observedValue: s.value })),
    });
  /** What a coach reads of the prompts of Maya, under row security. */
  const readBy = (who: string) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(
        `SELECT set_config('app.current_user_role', $1, true)`,
        roles[who],
      );
      return tx.communityWearablePrompt.findMany({
        where: { clientId: maya },
        include: { sources: { orderBy: { id: 'asc' } } },
      });
    });

  beforeAll(async () => {
    process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
    for (const id of [kim, lee, maya, sam]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `health-resend-${id}`,
          name: 'Test user',
          role: roles[id],
          coach_id: id === maya ? kim : id === sam ? lee : null,
        },
      });
    }
    await prisma.$executeRaw`INSERT INTO "community_workspaces"
        ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${workspace}::uuid, ${kim}, 'Test workspace', ${`resend-${workspace}`}, now())`;
    await prisma.wearableConnection.create({
      data: { id: health, user_id: maya, provider: 'APPLE_HEALTHKIT', status: 'connected' },
    });
    const ingestion = new IngestionService(db);
    const module = await Test.createTestingModule({
      controllers: [WearableSamplesController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: IngestionService, useValue: ingestion },
        { provide: WearableSamplesService, useValue: new WearableSamplesService(db, ingestion) },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          ctx.switchToHttp().getRequest().user = { id: maya, role: 'student' };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  beforeEach(async () => {
    await prisma.communityWearablePrompt.deleteMany({ where: { clientId: maya } });
    await prisma.wearableSample.deleteMany({ where: { user_id: maya } });
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    if (flag === undefined) delete process.env.FEATURE_WEARABLES_INGEST_POST;
    else process.env.FEATURE_WEARABLES_INGEST_POST = flag;
  });

  it('1, 2. sent again unchanged, with a new weight: all is stored, the prompt is as it was', async () => {
    const hrv = sample('hrv-1', 'HRV_MS', 1, 1, 42);
    expect(await ingest(hrv, sample('hrv-2', 'HRV_MS', 2, 2, 44))).toEqual([201, 2, 0]);
    const before = await stored('HRV_MS');
    await promptOver('HRV_MS', before);
    const seen = await readBy(kim);
    expect(seen[0].sources).toHaveLength(2);
    for (let i = 0; i < 2; i += 1) {
      const weight = sample(`w-${i}`, 'BODY_WEIGHT_KG', 3 + i, 3 + i, 80 + i);
      expect(await ingest(hrv, weight)).toEqual([201, 2, 0]);
    }
    expect(await stored('HRV_MS')).toEqual(before);
    expect((await stored('BODY_WEIGHT_KG')).map((r) => r.value)).toEqual([80, 81]);
    expect(await readBy(kim)).toEqual(seen);
    // Another coach reads neither the prompt nor its sources.
    expect(await readBy(lee)).toEqual([]);
  });

  it.each([
    ['another value', 0, 8, 450],
    ['another time and value', 0.5, 8, 450],
  ])(
    '1, 2. sent again with %s: the newest once, what Kim sees stays',
    async (_n, from, to, value) => {
      await ingest(sample('night', 'SLEEP_TOTAL_MIN', 0, 8, 480));
      const [night] = await stored('SLEEP_TOTAL_MIN');
      await promptOver('SLEEP_TOTAL_MIN', [night]);
      const seen = await readBy(kim);
      const again = sample('night', 'SLEEP_TOTAL_MIN', from, to, value);
      // Beside it a corrected record that no prompt names: replaced as always.
      await ingest(sample('free', 'HRV_MS', 1, 2, 41));
      const free = sample('free', 'HRV_MS', 1, 3, 40);
      expect(await ingest(again, free)).toEqual([201, 2, 0]);
      expect(await ingest(again, free)).toEqual([201, 2, 0]);
      expect((await stored('HRV_MS')).map((r) => [r.to, r.value])).toEqual([[3, 40]]);
      expect(await stored('SLEEP_TOTAL_MIN')).toEqual([{ ...night, from, to, value }]);
      expect(await readBy(kim)).toEqual(seen);
      expect(Number(seen[0].sources[0].observedValue)).toBe(480);
    },
  );

  it('1, 2. two named records that change places keep their own samples', async () => {
    await ingest(sample('a', 'HRV_MS', 1, 1, 41), sample('b', 'HRV_MS', 2, 2, 42));
    const [a, b] = await stored('HRV_MS');
    await promptOver('HRV_MS', [a, b]);
    const seen = await readBy(kim);
    // A record is found again only near its old time, so each brings a second sample on that side.
    const out = await ingest(
      sample('a', 'HRV_MS', 2, 2, 51),
      sample('b', 'HRV_MS', 1, 1, 52),
      sample('a', 'HRV_MS', 0, 0, 50),
      sample('b', 'HRV_MS', 3, 3, 53),
    );
    expect(out).toEqual([201, 4, 0]);
    const now = await stored('HRV_MS');
    expect(now.map((r) => [r.record, r.value])).toEqual([
      ['a', 50],
      ['b', 52],
      ['a', 51],
      ['b', 53],
    ]);
    // Each takes the place the other one leaves: the first new sample of its own record.
    expect(now.find((r) => r.id === a.id)).toMatchObject({ record: 'a', value: 51 });
    expect(now.find((r) => r.id === b.id)).toMatchObject({ record: 'b', value: 52 });
    expect(await readBy(kim)).toEqual(seen);
  });

  it('1, 2. a record that has fewer samples now is counted once, and the prompt keeps each source', async () => {
    await ingest(...[1, 2, 3].map((h) => sample('long', 'HRV_MS', h, h, 40 + h)));
    await promptOver('HRV_MS', await stored('HRV_MS'));
    const [{ sources }] = await readBy(kim);
    // One interval over all three.
    expect(await ingest(sample('long', 'HRV_MS', 1, 3, 40))).toEqual([201, 1, 0]);
    const now = await stored('HRV_MS');
    expect(now.map((r) => r.value)).toEqual([40]);
    const [after] = await readBy(kim);
    expect(after.sources).toEqual(sources.map((s) => ({ ...s, sampleId: now[0].id })));
  });

  it('1, 2. a named record that moves onto the time of another record: one sample, the source stands', async () => {
    await ingest(sample('b', 'HRV_MS', 1, 3, 42), sample('a', 'HRV_MS', 2, 3, 41));
    const [b, a] = await stored('HRV_MS');
    await promptOver('HRV_MS', [a]);
    // As without a prompt: the time is taken, the sample of b stands and a is skipped.
    expect(await ingest(sample('a', 'HRV_MS', 1, 3, 43))).toEqual([201, 0, 1]);
    expect(await stored('HRV_MS')).toEqual([b]);
    const [{ sources }] = await readBy(kim);
    expect(sources.map((s) => [s.sampleId, Number(s.observedValue)])).toEqual([[b.id, 41]]);
  });

  it('3. a record no prompt names goes the way it went: one transaction, a new row', async () => {
    const spy = jest.spyOn(prisma, '$transaction');
    await ingest(sample('free', 'HRV_MS', 1, 1, 41));
    const [first] = await stored('HRV_MS');
    expect(await ingest(sample('free', 'HRV_MS', 1, 1, 42))).toEqual([201, 1, 0]);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    const [second, ...more] = await stored('HRV_MS');
    expect(more).toEqual([]);
    expect(second.value).toBe(42);
    expect(second.id).not.toBe(first.id);
  });

  it('4. after a resend the prompt can be deleted, and the erasure of Maya takes all', async () => {
    const night = sample('night', 'SLEEP_TOTAL_MIN', 0, 8, 480);
    await ingest(night);
    const [{ id: sampleId }] = await stored('SLEEP_TOTAL_MIN');
    const sources = () => prisma.communityWearablePromptSource.count({ where: { sampleId } });
    await promptOver('SLEEP_TOTAL_MIN', await stored('SLEEP_TOTAL_MIN'));
    expect(await ingest(night)).toEqual([201, 1, 0]);
    expect(await sources()).toBe(1);
    await prisma.communityWearablePrompt.deleteMany({ where: { coachId: kim } });
    expect(await sources()).toBe(0);
    expect(await stored('SLEEP_TOTAL_MIN')).toHaveLength(1);

    await promptOver('SLEEP_TOTAL_MIN', await stored('SLEEP_TOTAL_MIN'));
    expect(await ingest(night)).toEqual([201, 1, 0]);
    await prisma.$transaction((tx) =>
      executeErasureManifest(tx, {
        userId: maya,
        email: `health-resend-${maya}`,
        tombstoneEmail: `gone-${maya}`,
        now: new Date(),
      }),
    );
    expect(await stored('SLEEP_TOTAL_MIN')).toEqual([]);
    expect(await prisma.communityWearablePrompt.count({ where: { clientId: maya } })).toBe(0);
    expect(await sources()).toBe(0);
  });
});
