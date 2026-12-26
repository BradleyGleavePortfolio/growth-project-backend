// @ts-nocheck
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient, type Role } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { WearablePromptsRepository } from '../../src/community/wearable-prompts/wearable-prompts.repository';
import { WearablePromptsService } from '../../src/community/wearable-prompts/wearable-prompts.service';
import { PrismaService } from '../../src/prisma.service';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { NormalizedSample } from '../../src/wearables/normalization/normalizer.types';
import { WearableSamplesService } from '../../src/wearables/samples/wearable-samples.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const url = new URL(liveTestDatabaseUrl({ required: true }));
const admin = new PrismaClient({ datasources: { db: { url: url.toString() } } });
// The role the app has: service_role, no superuser.
const svc = new PrismaClient({
  datasources: {
    db: { url: `${url.origin === 'null' ? `${url.protocol}//${url.username}:${url.password}@${url.host}` : url.origin}${url.pathname}?connection_limit=8&options=-c%20role%3Dservice_role` },
  },
});
const db = cast<PrismaService>(svc);
const ingestion = new IngestionService(db);
const prompts = new WearablePromptsRepository(db);
const samplesApi = new WearableSamplesService(db, ingestion);
const promptsApi = new WearablePromptsService(
  prompts,
  cast({ isWorkspaceCoach: async () => true }),
  cast({}), cast({}), cast({}), cast({}), cast({}), db,
);
const [named, twin, kim, sam, workspace] = Array.from({ length: 5 }, () => randomUUID());
const conn: Record<string, string> = { [named]: randomUUID(), [twin]: randomUUID(), [sam]: randomUUID() };
const roles: Record<string, Role> = { [named]: 'student', [twin]: 'student', [sam]: 'student', [kim]: 'coach' };
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const at = (h: number) => new Date(T0 + h * HOUR);
const say = (...x: unknown[]) => process.stderr.write(`\n● LO ${x.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ')}\n`);
type M = 'HRV_MS' | 'RESTING_HEART_RATE_BPM' | 'SLEEP_TOTAL_MIN' | 'BODY_WEIGHT_KG';
type S = { id: string | null; m: M; from: number; to: number; v: number };
const fit = (m: M) => m === 'BODY_WEIGHT_KG' || m === 'RESTING_HEART_RATE_BPM';
const full = (user: string, s: S): NormalizedSample =>
  cast<NormalizedSample>({
    userId: user, connectionId: conn[user], provider: 'HEALTH_CONNECT', metric: s.m,
    bucket: fit(s.m) ? 'HEALTH_FITNESS' : 'SLEEP_RECOVERY', value: s.v, unit: 'u',
    startAt: at(s.from), endAt: at(s.to), sourceTz: null, sourceRecordId: s.id, rawRef: null,
  });
const send = (user: string, ...s: S[]) => ingestion.ingest(s.map((x) => full(user, x)));
const rowsOf = (user: string) =>
  admin.wearableSample.findMany({ where: { user_id: user }, orderBy: [{ metric: 'asc' }, { start_at: 'asc' }, { end_at: 'asc' }] });
const plain = async (user: string) =>
  (await rowsOf(user)).map((r) => [r.metric, r.source_record_id, (r.start_at.getTime() - T0) / HOUR, (r.end_at.getTime() - T0) / HOUR, r.value, r.connection_id === conn[user]].join('|'));
const clean = async () => {
  await admin.communityWearablePrompt.deleteMany({});
  await admin.wearableSample.deleteMany({});
};
const over = (metric: string, src: { id: string; value: number }[]) =>
  prompts.createPromptWithSources({
    workspaceId: workspace, coachId: kim, clientId: named, metricKey: metric, promptText: 'x',
    sources: src.map((s) => ({ sampleId: s.id, metricKey: metric, observedValue: s.value })),
  });
const sources = () => admin.communityWearablePromptSource.findMany({ orderBy: { id: 'asc' } });

beforeAll(async () => {
  for (const id of [kim, named, twin, sam]) {
    await admin.user.create({ data: { id, supabase_id: id, email: `lo-${id}`, name: 'Test', role: roles[id], coach_id: id === kim ? null : kim } });
  }
  await admin.$executeRaw`INSERT INTO "community_workspaces" ("id","coach_id","name","slug","updated_at") VALUES (${workspace}::uuid, ${kim}, 'W', ${`lo-${workspace}`}, now())`;
  for (const u of [named, twin, sam]) {
    await admin.wearableConnection.create({ data: { id: conn[u], user_id: u, provider: 'HEALTH_CONNECT', status: 'connected' } });
  }
});
beforeEach(clean);
afterAll(async () => { await svc.$disconnect(); await admin.$disconnect(); });

it('LO-a the role of the app sees the sources of the coach prompt; the ones under row security do not', async () => {
  const who = await svc.$queryRaw`SELECT current_user::text AS u, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user`;
  say('role', who);
  expect(who).toEqual([{ u: 'service_role', rolsuper: false, rolbypassrls: true }]);
  await send(named, { id: 'r', m: 'HRV_MS', from: 1, to: 1, v: 40 });
  await over('HRV_MS', await rowsOf(named));
  expect(await svc.communityWearablePromptSource.count()).toBe(1);
  expect(await send(named, { id: 'r', m: 'HRV_MS', from: 1, to: 1, v: 41 })).toEqual({ inserted: 1, skipped: 0 });
  expect((await rowsOf(named)).map((r) => r.value)).toEqual([41]);
});

it('LO-twin a client with prompts ends exactly like a client without, answer and rows', async () => {
  let seed = 1444;
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n: number) => Math.floor(rnd() * n);
  const one = (): S => {
    const from = int(5);
    return { id: rnd() < 0.08 ? null : `r${int(3)}`, m: rnd() < 0.75 ? 'HRV_MS' : 'SLEEP_TOTAL_MIN', from, to: from + int(3), v: 10 + int(80) };
  };
  const batch = () => Array.from({ length: 1 + int(6) }, one);
  const tx = jest.spyOn(svc, '$transaction');
  const seen = { rounds: 0, sends: 0, second: 0, sourceMoved: 0, shared: 0, errors: 0 };
  for (let round = 0; round < 220; round += 1) {
    await clean();
    const log: unknown[] = [];
    const both = async (b: S[]) => {
      log.push(b);
      const t = await send(twin, ...b);
      tx.mockClear();
      let n: unknown;
      try { n = await send(named, ...b); } catch (e) { seen.errors += 1; n = String(e).slice(0, 300); }
      if (tx.mock.calls.length > 1) seen.second += 1;
      seen.sends += 1;
      const a = [n, await plain(named)];
      const c = [t, await plain(twin)];
      if (JSON.stringify(a) !== JSON.stringify(c)) say('DIFFERENT', { round, log, named: a, twin: c });
      expect(a).toEqual(c);
    };
    for (let i = 0; i < 1 + int(2); i += 1) await both(batch());
    const stored = await rowsOf(named);
    const pick = () => stored.filter(() => rnd() < 0.6);
    for (const key of ['HRV_MS', 'OTHER']) {
      const p = pick();
      if (p.length && (key === 'HRV_MS' || rnd() < 0.5)) await over(key, p);
    }
    const before = await sources();
    const metricOf = new Map(stored.map((s) => [s.id, s.metric]));
    log.push({ prompt: before.map((s) => stored.findIndex((r) => r.id === s.sampleId)) });
    let last: S[] = [];
    for (let i = 0; i < 4; i += 1) {
      last = i > 0 && rnd() < 0.35 ? last : batch();
      const old = await sources();
      await both(last);
      const now = await sources();
      expect(now.map((s) => [s.id, s.promptId, s.metricKey, String(s.observedValue)])).toEqual(before.map((s) => [s.id, s.promptId, s.metricKey, String(s.observedValue)]));
      const rows = new Map((await rowsOf(named)).map((r) => [r.id, r]));
      now.forEach((s, k) => {
        expect(rows.get(s.sampleId)?.metric).toBe(metricOf.get(before[k].sampleId));
        if (s.sampleId !== old[k].sampleId) seen.sourceMoved += 1;
      });
      if (new Set(now.map((s) => s.promptId + s.sampleId)).size < now.length) seen.shared += 1;
      expect([...rows.values()].filter((r) => !/^[0-9a-f]{64}$/.test(r.dedup_key))).toEqual([]);
    }
    seen.rounds += 1;
  }
  tx.mockRestore();
  say('twin', seen);
  expect(seen.second).toBeGreaterThan(100);
  expect(seen.sourceMoved).toBeGreaterThan(20);
}, 600_000);

it('LO-many one request over two clients, two metrics, the same record id: each keeps its own', async () => {
  const b = (v: number): S[] => [{ id: 'x', m: 'HRV_MS', from: 1, to: 2, v }, { id: 'x', m: 'SLEEP_TOTAL_MIN', from: 1, to: 2, v: v + 1 }];
  const all = (v: number) => [named, sam].flatMap((u) => b(v).map((s) => full(u, s)));
  await ingestion.ingest(all(40));
  const before = await rowsOf(named);
  await over('HRV_MS', before.filter((r) => r.metric === 'HRV_MS'));
  expect(await ingestion.ingest(all(50))).toEqual({ inserted: 4, skipped: 0 });
  expect((await rowsOf(named)).map((r) => r.value).sort()).toEqual([50, 51]);
  expect((await rowsOf(sam)).map((r) => r.value).sort()).toEqual([50, 51]);
});

it('LO-pages the pages of the client, of the coach and the card after 1, 2 and 10 sends, a correction, a shorter record, a deleted prompt', async () => {
  const day: S[] = [
    ...[1, 2, 3, 4, 5].map((d): S => ({ id: `h${d}`, m: 'HRV_MS', from: d * 24, to: d * 24, v: 40 + d })),
    { id: 'night', m: 'SLEEP_TOTAL_MIN', from: 118, to: 126, v: 480 },
    { id: 'series', m: 'RESTING_HEART_RATE_BPM', from: 120, to: 120, v: 60 },
    { id: 'series', m: 'RESTING_HEART_RATE_BPM', from: 121, to: 121, v: 62 },
  ];
  await send(named, ...day);
  for (const m of ['HRV_MS', 'SLEEP_TOTAL_MIN', 'RESTING_HEART_RATE_BPM'] as const) {
    await over(m, await prompts.findRecentSampleIds(named, cast(m), at(0)));
  }
  await admin.wearableInsightCache.create({ data: { user_id: named, side: 'client', bucket: 'SLEEP_RECOVERY', window_days: 7, payload: {}, model_used: 'x', prompt_version: 'x', expires_at: new Date(Date.now() + 5 * HOUR) } });
  const page = async () => {
    const q = (bucket: string) => cast<never>({ bucket, from: at(0), to: at(200), granularity: 'day', preferredOnly: true });
    const mine = [await samplesApi.getSeries(named, 'student', q('SLEEP_RECOVERY')), await samplesApi.getSeries(named, 'student', q('HEALTH_FITNESS'))];
    const coach = [
      await samplesApi.getSeries(kim, 'coach', cast<never>({ ...cast<object>(q('SLEEP_RECOVERY')), clientId: named })),
      await samplesApi.getSeries(kim, 'coach', cast<never>({ ...cast<object>(q('HEALTH_FITNESS')), clientId: named })),
    ];
    const strip = (r: { series: { metric: string; samples: { value: number }[]; buckets?: { agg: number; count: number }[] }[] }[]) =>
      r.flatMap((x) => x.series).filter((s) => s.samples.length).map((s) => [s.metric, s.samples.map((v) => v.value).join(','), (s.buckets ?? []).map((b) => `${b.agg}x${b.count}`).join(',')]);
    expect(strip(cast(coach))).toEqual(strip(cast(mine)));
    return strip(cast(mine));
  };
  const card = async () => (await promptsApi.list({ id: kim, role: 'coach' }, workspace, cast({ clientId: named }))).prompts.map((p) => ({ k: p.metricKey, t: p.promptText, v: p.sources.map((s) => s.observedValue).sort(), ids: new Set(p.sources.map((s) => s.sampleId)).size }));
  const first = [await page(), await card()];
  say('pages first', first);
  for (let i = 0; i < 10; i += 1) {
    expect(await send(named, ...day)).toEqual({ inserted: 8, skipped: 0 });
    if ([0, 1, 9].includes(i)) expect([await page(), await card()]).toEqual(first);
  }
  const cache = await admin.wearableInsightCache.findFirstOrThrow({ where: { user_id: named } });
  expect(cache.expires_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  const fixed = day.map((s) => (s.id === 'night' ? { ...s, from: 119, v: 420 } : s.id === 'h5' ? { ...s, v: 99 } : s)).filter((s, i) => i !== 7);
  // A shorter series: the second value is gone, one interval over both is sent.
  fixed[6] = { id: 'series', m: 'RESTING_HEART_RATE_BPM', from: 120, to: 121, v: 61 };
  expect(await send(named, ...fixed)).toEqual({ inserted: 7, skipped: 0 });
  const second = await page();
  const after = await card();
  say('pages corrected', second, after);
  expect(after.map((c) => [c.k, c.t, c.v])).toEqual((first[1] as typeof after).map((c) => [c.k, c.t, c.v]));
  await admin.communityWearablePrompt.deleteMany({ where: { clientId: named } });
  const tx = jest.spyOn(svc, '$transaction');
  expect(await send(named, ...fixed)).toEqual({ inserted: 7, skipped: 0 });
  expect(tx).toHaveBeenCalledTimes(1);
  tx.mockRestore();
  expect(await page()).toEqual(second);
});

it('LO-time a full request with many named records, all moved', async () => {
  for (const [size, held] of [[250, 60], [250, 250], [2000, 400]]) {
    await clean();
    const make = (shift: number, v: number) => Array.from({ length: size }, (_, i): S => ({ id: `q${i}`, m: 'HRV_MS', from: i * 3, to: i * 3 + 1 + shift, v }));
    await send(named, ...make(0, 40));
    await send(twin, ...make(0, 40));
    const r = await rowsOf(named);
    await over('HRV_MS', r.slice(0, held));
    const t = Date.now();
    expect(await send(named, ...make(1, 41))).toEqual({ inserted: size, skipped: 0 });
    const a = Date.now() - t;
    const t2 = Date.now();
    await send(twin, ...make(1, 41));
    say('time', { size, held, second_way_ms: a, first_way_ms: Date.now() - t2 });
    expect(await rowsOf(named)).toHaveLength(size);
    expect(a).toBeLessThan(10_000);
  }
}, 240_000);

it('LO-race the same corrected request twice at the same moment, and a prompt made meanwhile', async () => {
  const out: Record<string, number> = {};
  const count = (k: string) => { out[k] = (out[k] ?? 0) + 1; };
  for (let i = 0; i < 40; i += 1) {
    await clean();
    const v = (n: number, shift: number) => [1, 2, 3, 4].map((h): S => ({ id: `r${h}`, m: 'HRV_MS', from: h * 5, to: h * 5 + 1 + shift, v: n + h }));
    await send(named, ...v(10, 0));
    await send(twin, ...v(10, 0));
    await over('HRV_MS', (await rowsOf(named)).slice(0, 2));
    for (const [who, user] of [['named', named], ['twin', twin]] as const) {
      const res = await Promise.allSettled([send(user, ...v(20, 1)), send(user, ...v(20, 1))]);
      res.forEach((r) => count(`${who} ${r.status === 'fulfilled' ? 'ok' : `error ${(r.reason as { code?: string }).code ?? String(r.reason).slice(0, 80)}`}`));
      await send(user, ...v(20, 1));
      expect((await rowsOf(user)).map((r) => r.value)).toEqual([21, 22, 23, 24]);
    }
    await admin.communityWearablePrompt.deleteMany({});
    const rows = await rowsOf(named);
    const res = await Promise.allSettled([send(named, ...v(30, 0)), over('HRV_MS', rows)]);
    count(`with prompt: ingest ${res[0].status} prompt ${res[1].status}`);
    await send(named, ...v(30, 0));
    expect((await rowsOf(named)).map((r) => r.value)).toEqual([31, 32, 33, 34]);
  }
  say('race', out);
}, 400_000);

it('LO-provider the provider that synced last is the one shown, also after a named resend', async () => {
  const oura = randomUUID();
  await admin.wearableConnection.create({ data: { id: oura, user_id: named, provider: 'OURA', status: 'connected' } });
  const a: S = { id: 'a', m: 'HRV_MS', from: 1, to: 2, v: 40 };
  const other = cast<NormalizedSample>({ ...cast<object>(full(named, { ...a, id: 'o', v: 70 })), connectionId: oura, provider: 'OURA' });
  await send(named, a);
  await over('HRV_MS', await rowsOf(named));
  await new Promise((r) => setTimeout(r, 20));
  await ingestion.ingest([other]);
  const shown = async () => (await ingestion.resolveBest(named, cast('HRV_MS'), at(0), at(5))).map((r) => r.value);
  expect(await shown()).toEqual([70]);
  await new Promise((r) => setTimeout(r, 20));
  await send(named, { ...a, v: 41 });
  expect(await shown()).toEqual([41]);
});

it('LO-week a sync that was stuck: the next refresh brings each day back once; then the workspace and the account go', async () => {
  const days = Array.from({ length: 30 }, (_, d): S[] => [
    { id: `h${d}`, m: 'HRV_MS', from: d * 24, to: d * 24, v: 40 + d },
    { id: `n${d}`, m: 'SLEEP_TOTAL_MIN', from: d * 24 - 2, to: d * 24 + 6, v: 400 + d },
  ]);
  await send(named, ...days.slice(0, 23).flat());
  await over('HRV_MS', await prompts.findRecentSampleIds(named, cast('HRV_MS'), at(0)));
  await over('SLEEP_TOTAL_MIN', await prompts.findRecentSampleIds(named, cast('SLEEP_TOTAL_MIN'), at(0)));
  const week = days.slice(21).flat().map((s) => ({ ...s, v: s.v + 0.5 }));
  await send(named, ...week, { id: 'w', m: 'BODY_WEIGHT_KG', from: 700, to: 700, v: 80 });
  await send(named, ...week, { id: 'w', m: 'BODY_WEIGHT_KG', from: 700, to: 700, v: 80 });
  const now = await rowsOf(named);
  expect(now).toHaveLength(61);
  expect(now.filter((r) => r.value % 1 === 0.5)).toHaveLength(18);
  // A move onto another record's place, so a source hangs on a sample of another record; then everything goes.
  await send(named, { id: 'h22', m: 'HRV_MS', from: 22 * 24, to: 23 * 24, v: 1 });
  await admin.$transaction((tx) => executeErasureManifest(tx, { userId: named, email: `lo-${named}`, tombstoneEmail: `gone-${named}`, now: new Date() }));
  expect(await rowsOf(named)).toEqual([]);
  expect(await sources()).toEqual([]);
});
