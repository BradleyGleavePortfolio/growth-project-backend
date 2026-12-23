// Throwaway probe of a review seat. Never merge.
import { randomUUID } from 'crypto';
import { appendFileSync } from 'fs';
import type { AddressInfo } from 'net';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { signUnsubscribeToken } from '../../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { renderDigestUnsubscribePage } from '../../src/public-pages/public-pages.html';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl() ?? '';
const CALM = renderDigestUnsubscribePage('done');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (o: unknown) => appendFileSync('/tmp/rls-suites/zz-ls-probe.txt', `${JSON.stringify(o)}\n`);
const client = (limit: number, name: string) => {
  const url = new URL(DB_URL);
  url.searchParams.set('connection_limit', String(limit));
  url.searchParams.set('pool_timeout', '10');
  url.searchParams.set('application_name', name);
  return new PrismaService({ datasources: { db: { url: url.href } } });
};
type Rig = { app: INestApplication; base: string; prisma: PrismaService };

describe('probe', () => {
  const holder = client(25, 'holder');
  const rigs: Rig[] = [];
  /** mode: head = as it is; five = the library's own five seconds; plain = no transaction around the save, as on main */
  async function rig(limit: number, name: string, mode: 'head' | 'five' | 'plain'): Promise<Rig> {
    const prisma = client(limit, name);
    if (mode === 'five') {
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
      Object.defineProperty(prisma, '$transaction', {
        value: (fn: unknown, o: object) => real(fn, { ...o, timeout: 5_000 }),
      });
    }
    const service = new NotificationsService(prisma, new AuditService(prisma));
    if (mode === 'plain')
      service.turnEmailOff = async (id, field, ctx) => {
        const u = await prisma.user.findUnique({ where: { id }, select: { deleted_at: true } });
        if (!u || u.deleted_at) return false;
        await service.updatePreferences(id, { [field]: false }, ctx);
        return true;
      };
    const mod = await Test.createTestingModule({
      controllers: [DigestUnsubscribeController],
      providers: [{ provide: NotificationsService, useValue: service }],
    }).compile();
    const app = mod.createNestApplication({ logger: false });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const r = { app, prisma, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
    rigs.push(r);
    return r;
  }
  beforeAll(() => {
    process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
  });
  afterEach(async () => {
    for (const r of rigs.splice(0)) {
      await r.app.close();
      await r.prisma.$disconnect();
    }
  });
  afterAll(async () => {
    await holder.$disconnect();
  });
  async function person(withRow: boolean, over: object = {}) {
    const id = randomUUID();
    await holder.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'P', ...over },
    });
    if (withRow) await holder.notificationPreferences.create({ data: { user_id: id } });
    return id;
  }
  async function tap(r: Rig, id: string) {
    const t0 = Date.now();
    const res = await fetch(`${r.base}/email/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(id, 'digest'))}`, { method: 'POST' });
    const text = await res.text();
    return { status: res.status, calm: text === CALM, ms: Date.now() - t0, body: text === CALM ? 'calm page' : text.slice(0, 300), type: res.headers.get('content-type') };
  }
  async function stored(id: string) {
    await wait(200);
    const row = await holder.notificationPreferences.findUnique({ where: { user_id: id } });
    return { digest_email: row?.digest_email ?? null, message_push: row?.message_push ?? null, audits: await holder.auditLog.count({ where: { target_id: id } }) };
  }
  /** another save holds the preferences row (or its first insert) for ms */
  async function hold(id: string, withRow: boolean, ms: number) {
    let up: () => void = () => undefined;
    const open = new Promise<void>((r) => (up = r));
    const done = holder.$transaction(
      async (tx) => {
        if (withRow) await tx.notificationPreferences.update({ where: { user_id: id }, data: { message_push: false } });
        else await tx.notificationPreferences.create({ data: { user_id: id, message_push: false } });
        up();
        await wait(ms);
      },
      { timeout: 90_000, maxWait: 60_000 },
    );
    await open;
    return done;
  }
  const busy = async (app: string) =>
    holder.$queryRawUnsafe<Array<{ state: string; w: string | null; n: number }>>(
      `SELECT state, wait_event_type AS w, count(*)::int AS n FROM pg_stat_activity WHERE application_name = '${app}' GROUP BY 1, 2`,
    );

  it('held for 2.5 to 30 seconds, living and deleted', async () => {
    const r = await rig(20, 'lengths', 'head');
    const jobs: Promise<unknown>[] = [];
    for (const ms of [2_500, 6_000, 12_000, 18_500, 23_000, 30_000])
      for (const withRow of [true, false])
        jobs.push(
          (async () => {
            const id = await person(withRow);
            const other = hold(id, withRow, ms);
            await wait(600);
            const a = await tap(r, id);
            const now = Date.now();
            await other;
            say({ case: 'living', withRow, heldMs: ms, ...a, releasedAfterAnswerMs: Date.now() - now, stored: await stored(id) });
          })(),
        );
    for (const ms of [2_500, 6_000])
      for (const withRow of [true, false])
        jobs.push(
          (async () => {
            const id = await person(withRow, { deleted_at: new Date() });
            const other = hold(id, withRow, ms);
            await wait(600);
            const a = await tap(r, id);
            await other;
            say({ case: 'deleted', withRow, heldMs: ms, ...a, stored: await stored(id) });
          })(),
        );
    await Promise.all(jobs);
  }, 120_000);

  it('how long one tap keeps a connection when the row is held for 40 seconds', async () => {
    const r = await rig(5, 'one-tap', 'head');
    const id = await person(true);
    const other = hold(id, true, 40_000);
    await wait(500);
    const t0 = Date.now();
    let answered: unknown = null;
    void tap(r, id).then((a) => (answered = { at: Date.now() - t0, status: a.status }));
    for (let s = 0; s < 44; s += 4) {
      await wait(4_000);
      say({ case: 'one tap', second: Math.round((Date.now() - t0) / 1000), answered, connections: await busy('one-tap') });
    }
    await other;
    say({ case: 'one tap end', stored: await stored(id) });
  }, 120_000);

  it.each(['head', 'five', 'plain'] as const)(
    'pool of ten, 15 taps of one person whose row is held for 30 seconds, others on the same pool: %s',
    async (mode) => {
      const name = `pool-${mode}`;
      const r = await rig(10, name, mode);
      const id = await person(true);
      const others = await Promise.all(Array.from({ length: 6 }, () => person(true)));
      await tap(r, others[0]);
      const other = hold(id, true, 30_000);
      await wait(500);
      const t0 = Date.now();
      const taps = Array.from({ length: 15 }, () => tap(r, id));
      await wait(500);
      const rest = others.slice(1).map((o, i) => wait(i * 5_000).then(async () => {
        const at = Date.now() - t0;
        const a = await tap(r, o);
        return { at, status: a.status, ms: a.ms };
      }));
      const plain = Array.from({ length: 28 }, (_, i) => wait(i * 1_000).then(async () => {
        const s = Date.now();
        try {
          await r.prisma.user.count({ where: { id } });
          return Date.now() - s;
        } catch (e) {
          return `error ${(e as { code?: string }).code} after ${Date.now() - s}`;
        }
      }));
      say({ case: 'pool', mode, others: await Promise.all(rest), reads: await Promise.all(plain) });
      const done = await Promise.all(taps);
      await other;
      say({ case: 'pool taps', mode, taps: done.map((d) => `${d.status} ${d.ms}`), stored: await stored(id) });
    },
    120_000,
  );

  it('a first save held for 12 seconds, then the row held for 12 more: the second try has its own limits', async () => {
    const r = await rig(5, 'second-try', 'head');
    const id = await person(false);
    const first = hold(id, false, 12_000);
    await wait(300);
    const second = holder.$transaction(
      async (tx) => {
        await tx.$executeRaw`INSERT INTO "NotificationPreferences" ("id", "user_id") VALUES (${randomUUID()}, ${id})
          ON CONFLICT ("user_id") DO UPDATE SET "message_push" = false`;
        await wait(12_000);
      },
      { timeout: 90_000 },
    ).then(() => 'ok', (e: Error) => e.message.slice(-300));
    await wait(500);
    const a = await tap(r, id);
    await first;
    say({ case: 'second try', ...a, second: await second, stored: await stored(id) });
  }, 120_000);
});
