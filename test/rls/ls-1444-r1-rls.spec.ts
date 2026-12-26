/** Attack cases of the LS lens, round 1. The judge of a request is main's own ingest over the same samples without any prompt. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient, WearableMetricType, WearableProvider } from '@prisma/client';
import { WearablePromptsRepository } from '../../src/community/wearable-prompts/wearable-prompts.repository';
import { PrismaService } from '../../src/prisma.service';
import { computeDedupKey } from '../../src/wearables/ingestion/dedup.util';
import { heldByPrompt } from '../../src/wearables/ingestion/held-samples';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { NormalizedSample } from '../../src/wearables/normalization/normalizer.types';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { IngestionService as MainIngestion } from './ls-1444-main-ingestion';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL) throw new Error('ls-1444: no TEST_DATABASE_URL');
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const MIN = 60_000;
const say = (s: string) => process.stderr.write(`\n● LS ${s}\n`);
const FKEY = 'community_wearable_prompt_sources_sampleId_fkey';

/** A small seeded random, so a red sequence can be run again. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('LS 1444 r1', () => {
  const prisma = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  let queries = 0;
  prisma.$on('query', () => {
    queries += 1;
  });
  const db = cast<PrismaService>(prisma);
  const head = new IngestionService(db);
  const main = new MainIngestion(db);
  const repo = new WearablePromptsRepository(db);
  const [kim, lee, kimSpace, leeSpace] = Array.from({ length: 4 }, () => randomUUID());
  type Client = { id: string; conn: Record<string, string> };

  const client = async (name = 'Test user'): Promise<Client> => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `ls-${id}`, name, role: 'student', coach_id: kim },
    });
    const conn: Record<string, string> = {};
    for (const provider of [WearableProvider.APPLE_HEALTHKIT, WearableProvider.HEALTH_CONNECT]) {
      conn[provider] = randomUUID();
      await prisma.wearableConnection.create({
        data: { id: conn[provider], user_id: id, provider, status: 'connected' },
      });
    }
    return { id, conn };
  };
  const smp = (
    c: Client,
    record: string | null,
    from: number,
    to: number,
    value: number,
    metric: WearableMetricType = WearableMetricType.HRV_MS,
    provider: WearableProvider = WearableProvider.APPLE_HEALTHKIT,
  ): NormalizedSample => ({
    userId: c.id,
    connectionId: c.conn[provider],
    provider,
    metric,
    bucket: 'SLEEP_RECOVERY',
    value,
    unit: 'ms',
    startAt: new Date(T0 + from * MIN),
    endAt: new Date(T0 + to * MIN),
    sourceRecordId: record,
  });
  const rowsOf = (...cs: Client[]) =>
    prisma.wearableSample.findMany({
      where: { user_id: { in: cs.map((c) => c.id) } },
      orderBy: [{ start_at: 'asc' }, { end_at: 'asc' }, { id: 'asc' }],
    });
  const plain = async (cs: Client[]) =>
    (await rowsOf(...cs))
      .map((r) => {
        const who = cs.findIndex((c) => c.id === r.user_id);
        return JSON.stringify([
          who,
          r.connection_id === cs[who].conn[r.provider],
          r.provider,
          r.metric,
          r.bucket,
          r.source_record_id,
          (r.start_at.getTime() - T0) / MIN,
          (r.end_at.getTime() - T0) / MIN,
          r.value,
          r.unit,
          r.source_tz,
          r.raw_ref,
        ]);
      })
      .sort();
  const prompt = (
    c: Client,
    rows: { id: string; value: number }[],
    coach = kim,
    space = kimSpace,
    key = randomUUID().slice(0, 8),
  ) =>
    repo.createPromptWithSources({
      workspaceId: space,
      coachId: coach,
      clientId: c.id,
      metricKey: key,
      promptText: 'text',
      sources: rows.map((r) => ({ sampleId: r.id, metricKey: key, observedValue: r.value })),
    });
  const sourcesOf = (...cs: Client[]) =>
    prisma.communityWearablePromptSource.findMany({
      where: { prompt: { clientId: { in: cs.map((c) => c.id) } } },
      orderBy: { id: 'asc' },
    });
  /** What must be true at any time: keys fit their rows, nothing marked, each source has a sample of its client. */
  const whole = async (...cs: Client[]) => {
    const rows = await rowsOf(...cs);
    for (const r of rows) {
      expect(r.dedup_key).toBe(
        computeDedupKey({
          userId: r.user_id,
          provider: r.provider,
          metric: r.metric,
          startAt: r.start_at,
          endAt: r.end_at,
        }),
      );
    }
    const ids = new Set(rows.map((r) => r.id));
    for (const s of await sourcesOf(...cs)) expect(ids.has(s.sampleId)).toBe(true);
    return rows;
  };

  beforeAll(async () => {
    for (const [id, space] of [
      [kim, kimSpace],
      [lee, leeSpace],
    ]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `ls-${id}`, name: 'Coach', role: 'coach' },
      });
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${space}::uuid, ${id}, 'Space', ${`ls-${space}`}, now())`;
    }
  });
  afterAll(() => prisma.$disconnect());

  it('main refuses for the reason named, and the text of the refusal is the one looked for', async () => {
    const c = await client();
    await main.ingest([smp(c, 'a', 1, 1, 41)]);
    await prompt(c, await rowsOf(c));
    const err = await main.ingest([smp(c, 'a', 1, 1, 42), smp(c, 'n', 5, 5, 9)]).catch((e) => e);
    expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    say(`main: ${err.code} meta ${JSON.stringify(err.meta)}`);
    expect([err.code, heldByPrompt(err)]).toEqual(['P2003', true]);
    expect((await rowsOf(c)).map((r) => r.value)).toEqual([41]);
    const like = (meta: Record<string, unknown>, code = 'P2003', text = 'x') =>
      heldByPrompt(new Prisma.PrismaClientKnownRequestError(text, { code, clientVersion: 't', meta }));
    expect(like({ field_name: `${FKEY} (index)` })).toBe(true);
    expect(like({}, 'P2003', `Foreign key constraint violated on the constraint: \`${FKEY}\``)).toBe(true);
    expect(like({ constraint: 'community_wearable_prompt_sources_promptId_fkey' })).toBe(false);
    expect(like({ constraint: 'WearableSample_connection_id_fkey' })).toBe(false);
    expect(like({ constraint: FKEY }, 'P2002')).toBe(false);
    expect(like({})).toBe(false);
  });

  it('two prompts of two coaches over one sample: both keep their source, value corrected once, also when the source goes on', async () => {
    const c = await client();
    await head.ingest([smp(c, 'a', 1, 3, 41), smp(c, 'b', 1, 4, 50)]);
    const a = (await rowsOf(c)).find((r) => r.source_record_id === 'a')!;
    await prompt(c, [a]);
    await prompt(c, [a], lee, leeSpace);
    const before = await sourcesOf(c);
    expect(await head.ingest([smp(c, 'a', 1, 3, 44)])).toEqual({ inserted: 1, skipped: 0 });
    expect(await sourcesOf(c)).toEqual(before);
    // Now onto the time of b: both sources go on to b.
    expect(await head.ingest([smp(c, 'a', 1, 4, 45)])).toEqual({ inserted: 0, skipped: 1 });
    const [only, ...more] = await whole(c);
    expect([only.source_record_id, only.value, more.length]).toEqual(['b', 50, 0]);
    expect(await sourcesOf(c)).toEqual(before.map((s) => ({ ...s, sampleId: only.id })));
    // Each prompt can still be deleted, and the sample is free again after the last one.
    await prisma.communityWearablePrompt.deleteMany({ where: { clientId: c.id } });
    expect(await main.ingest([smp(c, 'b', 1, 4, 51)])).toEqual({ inserted: 1, skipped: 0 });
  });

  it('two named samples of one record come back as one: the prompt holds one sample twice, nothing refuses it', async () => {
    const c = await client();
    await head.ingest([smp(c, 'a', 1, 1, 41), smp(c, 'a', 2, 2, 42)]);
    await prompt(c, await rowsOf(c));
    await head.ingest([smp(c, 'a', 1, 2, 43)]);
    const sources = await sourcesOf(c);
    const [one, ...more] = await whole(c);
    expect(more).toEqual([]);
    say(`one prompt, sources ${sources.length}, different samples ${new Set(sources.map((s) => s.sampleId)).size}`);
    expect(sources.map((s) => Number(s.observedValue)).sort()).toEqual([41, 42]);
    // And again, now that one sample is named twice.
    await head.ingest([smp(c, 'a', 1, 2, 44)]);
    expect((await whole(c)).map((r) => [r.id, r.value])).toEqual([[one.id, 44]]);
    await head.ingest([smp(c, 'a', 1, 1, 45), smp(c, 'a', 2, 2, 46)]);
    expect((await whole(c)).map((r) => r.value)).toEqual([45, 46]);
    expect(await sourcesOf(c)).toHaveLength(2);
  });

  it('a request that breaks after the second way wrote: nothing of it stands, the error is the other one', async () => {
    const c = await client('Quentin Testname');
    await head.ingest([smp(c, 'a', 1, 3, 41), smp(c, 'b', 5, 6, 42)]);
    await prompt(c, await rowsOf(c));
    const rows = await rowsOf(c);
    const sources = await sourcesOf(c);
    const said: unknown[] = [];
    const spies = (['log', 'error', 'warn', 'debug'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void said.push(a)),
    );
    const tx = jest.spyOn(prisma, '$transaction');
    const bad = { ...smp(c, 'n', 9, 9, 777.123), connectionId: randomUUID() };
    const err = await head
      .ingest([smp(c, 'a', 2, 3, 777.456), smp(c, 'b', 5, 6, 777.789), bad])
      .catch((e) => e);
    expect(tx).toHaveBeenCalledTimes(2);
    expect(err.code).toBe('P2003');
    expect(heldByPrompt(err)).toBe(false);
    expect(await rowsOf(c)).toEqual(rows);
    expect(await sourcesOf(c)).toEqual(sources);
    // No prompt in it: one try only.
    tx.mockClear();
    const other = await client();
    const err2 = await head
      .ingest([{ ...smp(other, 'n', 9, 9, 777.123), connectionId: randomUUID() }])
      .catch((e) => e);
    expect([err2.code, tx.mock.calls.length]).toEqual(['P2003', 1]);
    tx.mockRestore();
    // A good one through the second way, for its log line too.
    await head.ingest([smp(c, 'a', 2, 3, 777.456)]);
    spies.forEach((s) => s.mockRestore());
    const text = JSON.stringify(said) + String(err.message) + JSON.stringify(err.meta);
    say(`log lines ${said.length}; the error: ${JSON.stringify(err.meta)}; ${JSON.stringify(said).slice(0, 900)}`);
    expect(said.length).toBeGreaterThanOrEqual(3);
    expect(text).not.toMatch(/777|Quentin|Testname/);
    await whole(c);
  });

  it('the same phone twice and more in one moment: one of each record, no mark left, sources stand', async () => {
    const errors: Record<string, Record<string, number>> = { head: {}, main: {} };
    const doubles = { head: 0, main: 0 };
    for (let round = 0; round < 40; round += 1) {
      for (const [side, service] of [
        ['head', head],
        ['main', main],
      ] as const) {
        const c = await client();
        await main.ingest([smp(c, 'a', 1, 5, 1), smp(c, 'b', 11, 15, 2), smp(c, 'f', 21, 25, 3)]);
        if (side === 'head') await prompt(c, (await rowsOf(c)).slice(0, 2));
        const before = await sourcesOf(c);
        const shift = round % 2;
        const out = await Promise.allSettled(
          [1, 2, 3, 4].map((n) =>
            service.ingest(
              (n % 2 ? [0, 1, 2] : [2, 1, 0]).map((k) =>
                smp(c, 'abf'[k], 1 + 10 * k + (shift && n % 3 === k ? 1 : 0), 5 + 10 * k, 100 * n + k),
              ),
            ),
          ),
        );
        for (const o of out) {
          if (o.status === 'rejected') {
            const e = o.reason as { code?: string; message: string };
            const key = `${e.code ?? '?'} ${/deadlock/i.test(e.message) ? 'deadlock' : e.message.slice(-90).replace(/\s+/g, ' ')}`;
            errors[side][key] = (errors[side][key] ?? 0) + 1;
          }
        }
        const rows = await whole(c);
        expect(new Set(rows.map((r) => r.source_record_id)).size).toBe(3);
        if (rows.length > 3) doubles[side] += 1;
        const after = await sourcesOf(c);
        expect(after.map((s) => [s.id, String(s.observedValue)])).toEqual(
          before.map((s) => [s.id, String(s.observedValue)]),
        );
        // The next refresh puts it right, whatever happened.
        await service.ingest([0, 1, 2].map((k) => smp(c, 'abf'[k], 1 + 10 * k, 5 + 10 * k, 900 + k)));
        expect((await whole(c)).map((r) => r.value)).toEqual([900, 901, 902]);
      }
    }
    say(`40 rounds of 4 at once: errors ${JSON.stringify(errors)}, rounds with a record twice ${JSON.stringify(doubles)}`);
  }, 240_000);

  it('any order of requests: rows and counts are those of main without a prompt; each source stays', async () => {
    const runs = Number(process.env.LS_SEQ ?? 220);
    let held = 0;
    let steps = 0;
    const spy = jest.spyOn(prisma, '$transaction');
    for (let seed = 1; seed <= runs; seed += 1) {
      const r = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
      const free = [await client(), await client()];
      const named = [await client(), await client()];
      let promised: string[] = [];
      const trace: string[] = [];
      for (let step = 0; step < 6; step += 1) {
        const plan = Array.from({ length: 1 + Math.floor(r() * 8) }, () => {
          const from = Math.floor(r() * 6);
          return [
            r() < 0.7 ? 0 : 1,
            r() < 0.1 ? null : pick(['r1', 'r2', 'r3']),
            from,
            from + Math.floor(r() * 4),
            Math.floor(r() * 1e6) / 1000,
            r() < 0.75 ? WearableMetricType.HRV_MS : WearableMetricType.SLEEP_TOTAL_MIN,
            r() < 0.75 ? WearableProvider.APPLE_HEALTHKIT : WearableProvider.HEALTH_CONNECT,
          ] as const;
        });
        trace.push(JSON.stringify(plan));
        const to = (cs: Client[]) => plan.map(([who, ...rest]) => smp(cs[who], ...rest));
        const expected = await main.ingest(to(free));
        spy.mockClear();
        const got = await head.ingest(to(named)).catch((e) => {
          throw new Error(`seed ${seed} step ${step}: ${e.message}\n${trace.join('\n')}`);
        });
        if (spy.mock.calls.length === 2) held += 1;
        steps += 1;
        expect({ seed, step, ...got }).toEqual({ seed, step, ...expected });
        expect({ seed, step, rows: await plain(named) }).toEqual({ seed, step, rows: await plain(free) });
        await whole(...named);
        const sources = await sourcesOf(...named);
        expect(sources.map((s) => `${s.id} ${s.promptId} ${s.metricKey} ${s.observedValue}`)).toEqual(promised);
        if (r() < 0.6) {
          for (const c of named) {
            const some = (await rowsOf(c)).filter(() => r() < 0.5);
            if (some.length) await prompt(c, some, r() < 0.5 ? kim : lee, kimSpace);
          }
          promised = (await sourcesOf(...named)).map(
            (s) => `${s.id} ${s.promptId} ${s.metricKey} ${s.observedValue}`,
          );
        }
      }
    }
    spy.mockRestore();
    say(`${runs} random sequences, ${steps} requests, ${held} of them the second way: all as main without a prompt`);
    expect(held).toBeGreaterThan(runs / 2);
  }, 420_000);

  it('how long the second way takes, and how many statements', async () => {
    const time = async (what: string, c: Client, req: NormalizedSample[], n: number) => {
      const t = Date.now();
      queries = 0;
      const out = await head.ingest(req).catch((e) => `${e.code} ${e.message.slice(-160).replace(/\s+/g, ' ')}`);
      const ms = Date.now() - t;
      await new Promise((r) => setTimeout(r, 200));
      say(`time: ${what}: ${ms} ms, ${queries} statements, ${JSON.stringify(out)}`);
      if (n <= 250) expect(typeof out).toBe('object');
      await whole(c);
    };
    for (const [size, namedCount] of [
      [250, 20],
      [250, 250],
      [2000, 2000],
    ]) {
      const c = await client();
      const list = (dt: number, v: number) =>
        Array.from({ length: size }, (_, i) => smp(c, `m${i}`, i, i + dt, v + i));
      await main.ingest(list(0, 0));
      await prompt(c, (await rowsOf(c)).slice(-namedCount));
      await time(`${size} samples, ${namedCount} named, unchanged`, c, list(0, 0), size);
      await time(`${size} samples, ${namedCount} named, each another time`, c, list(0.5, 7), size);
      const s = await client();
      const series = Array.from({ length: size }, (_, i) => smp(s, 'one', i, i, i));
      await main.ingest(series);
      await prompt(s, (await rowsOf(s)).slice(-namedCount));
      await time(`one record of ${size}, ${namedCount} named, comes back as one`, s, [smp(s, 'one', 0, size, 5)], size);
    }
  }, 240_000);
});
