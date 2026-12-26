/**
 * LS lens, round 1, on a real Postgres: a weight typed in pounds reaches the phone as the kilograms
 * of Apple Health, with every digit a number has (220.6 lb is 100.06247682200001 kg). The same list
 * sent again must write nothing (point 5 of the order).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../src/prisma.service';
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
  throw new Error('ls-1439-r1-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const KG_PER_LB = 0.45359237;

(DB_URL ? describe : describe.skip)('PUT /v1/wearables/samples/weights: pounds', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const [maya, health] = [randomUUID(), randomUUID()];
  const flag = process.env.FEATURE_WEARABLES_INGEST_POST;
  let h: Harness;
  /** One weight a day for thirty days, from 220.6 lb up in steps of 0.7 lb. */
  const month = Array.from({ length: 30 }, (_, i) =>
    weight(health, ago(i + 1), ((2206 + 7 * i) / 10) * KG_PER_LB),
  );
  const list = (samples: Wire[]): Wire => ({
    connectionId: health,
    from: ago(31).toISOString(),
    to: ago(0).toISOString(),
    samples,
  });
  const rows = () =>
    prisma.wearableSample.findMany({ where: { user_id: maya }, orderBy: { start_at: 'desc' } });

  beforeAll(async () => {
    process.env.FEATURE_WEARABLES_INGEST_POST = 'true';
    await prisma.user.create({
      data: {
        id: maya,
        supabase_id: maya,
        email: `ls-1439-r1-${maya}`,
        name: 'Test user',
        role: 'student',
      },
    });
    await prisma.wearableConnection.create({
      data: {
        id: health,
        user_id: maya,
        provider: 'APPLE_HEALTHKIT',
        status: 'connected',
        external_account_id: health,
      },
    });
    h = await openHarness(cast<PrismaService>(prisma), (id) =>
      prisma.user.findUnique({ where: { id } }),
    );
  });
  beforeEach(() => prisma.wearableSample.deleteMany({ where: { user_id: maya } }));
  afterAll(async () => {
    await h?.app.close();
    await prisma.$disconnect();
    if (flag === undefined) delete process.env.FEATURE_WEARABLES_INGEST_POST;
    else process.env.FEATURE_WEARABLES_INGEST_POST = flag;
  });

  it('B1. a month of weights typed in pounds: the same list again removes and adds nothing', async () => {
    expect((await h.put(maya, list(month))).body).toEqual({ removed: 0, added: 30, kept: 0 });
    const first = await rows();
    expect((await h.put(maya, list(month))).body).toEqual({ removed: 0, added: 0, kept: 30 });
    expect(await rows()).toEqual(first);
  });

  it('B1. weights the ingest stored are the same weights for the list', async () => {
    expect((await h.send(maya, 'POST', '/v1/wearables/samples/ingest', month)).status).toBe(201);
    const first = await rows();
    expect((await h.put(maya, list(month))).body).toEqual({ removed: 0, added: 0, kept: 30 });
    expect(await rows()).toEqual(first);
  });
});
