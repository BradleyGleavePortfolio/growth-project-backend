import { randomUUID } from 'crypto';
import { appendFileSync, mkdirSync } from 'fs';
import type { AddressInfo } from 'net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { signUnsubscribeToken } from '../../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { renderDigestUnsubscribePage } from '../../src/public-pages/public-pages.html';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const CALM = renderDigestUnsubscribePage('done');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const note = (what: string, v: unknown) => {
  mkdirSync('/tmp/rls-suites', { recursive: true });
  appendFileSync('/tmp/rls-suites/lo3-notes.txt', `LO3 ${what} ${JSON.stringify(v)}\n`);
};

(DB_URL ? describe : describe.skip)('LO3 attack', () => {
  const withLimit = (n: number) => {
    const url = new URL(DB_URL ?? '');
    url.searchParams.set('connection_limit', String(n));
    return new PrismaService({ datasources: { db: { url: url.href } } });
  };
  const prisma = withLimit(5);
  const jobs = withLimit(5);
  const secret = process.env.RECENT_AUTH_SECRET;
  const apps: INestApplication[] = [];
  let base = '';

  async function server(p: PrismaService) {
    const mod = await Test.createTestingModule({
      controllers: [DigestUnsubscribeController],
      providers: [
        { provide: NotificationsService, useValue: new NotificationsService(p, new AuditService(p)) },
      ],
    }).compile();
    const app = mod.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    apps.push(app);
    return `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }
  beforeAll(async () => {
    process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
    base = await server(prisma);
  });
  afterAll(async () => {
    for (const a of apps) await a.close();
    await prisma.$disconnect();
    await jobs.$disconnect();
    if (secret === undefined) delete process.env.RECENT_AUTH_SECRET;
    else process.env.RECENT_AUTH_SECRET = secret;
  });

  async function person(withRow: boolean, deleted = false) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'P',
        deleted_at: deleted ? new Date() : null,
      },
    });
    if (withRow) await prisma.notificationPreferences.create({ data: { user_id: id } });
    return id;
  }
  async function tap(userId: string, at = base) {
    const started = Date.now();
    const res = await fetch(
      `${at}/email/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(userId, 'digest'))}`,
      { method: 'POST' },
    );
    const body = await res.text();
    return { status: res.status, calm: body === CALM, ms: Date.now() - started, body: body === CALM ? '' : body.slice(0, 200) };
  }
  async function hold(id: string, withRow: boolean, ms: number) {
    let go: () => void = () => undefined;
    const open = new Promise<void>((r) => (go = r));
    const done = jobs.$transaction(
      async (tx) => {
        if (withRow)
          await tx.notificationPreferences.update({ where: { user_id: id }, data: { message_push: false } });
        else await tx.notificationPreferences.create({ data: { user_id: id, message_push: false } });
        go();
        await wait(ms);
      },
      { timeout: 120_000 },
    );
    await open;
    return done;
  }
  async function stored(id: string) {
    const row = await prisma.notificationPreferences.findUnique({ where: { user_id: id } });
    return { digest_email: row?.digest_email, message_push: row?.message_push, audits: await prisma.auditLog.count({ where: { target_id: id } }) };
  }
  const waiting = () =>
    jobs.$queryRaw`SELECT state, wait_event_type, left(query, 60) AS q, round(extract(epoch FROM now() - xact_start))::int AS s
      FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;

  it.each([
    [2_500, true], [2_500, false], [6_000, true], [6_000, false], [15_000, false], [18_500, true],
  ])('living person, held %i ms, row there: %s: calm and saved', async (ms, withRow) => {
    const id = await person(withRow);
    let other: Promise<unknown> = Promise.resolve();
    const started = hold(id, withRow, ms);
    other = started;
    await wait(300);
    const a = await tap(id);
    await other;
    await wait(200);
    const s = await stored(id);
    note(`held ${ms} row ${withRow}`, { a, s });
    expect(a).toMatchObject({ status: 200, calm: true });
    expect(s).toEqual({ digest_email: false, message_push: false, audits: 1 });
  }, 60_000);

  it.each([2_500, 6_000])('deleted person, row held %i ms: calm at once, nothing written', async (ms) => {
    const id = await person(true, true);
    const other = hold(id, true, ms);
    await wait(300);
    const a = await tap(id);
    await other;
    await wait(200);
    const s = await stored(id);
    note(`deleted held ${ms}`, { a, s });
    expect(a).toMatchObject({ status: 200, calm: true });
    expect(a.ms).toBeLessThan(1_500);
    expect(s).toEqual({ digest_email: true, message_push: false, audits: 0 });
  }, 60_000);

  it.each([[true], [false]])('measure: held 30 s, row there: %s', async (withRow) => {
    const id = await person(withRow);
    const other = hold(id, withRow, 30_000);
    await wait(300);
    const tapped = tap(id);
    const early = await Promise.race([tapped, wait(24_000).then(() => 'no answer after 24 s')]);
    const seen = await waiting();
    const a = await tapped;
    await other;
    await wait(500);
    note(`held 30000 row ${withRow}`, { early, a, seen, after: await stored(id), again: await tap(id), then: await stored(id) });
  }, 90_000);

  it('measure: does the limit of a transaction end a statement that waits for a lock', async () => {
    const id = await person(true);
    const other = hold(id, true, 6_000);
    await wait(300);
    const t = Date.now();
    const r = await prisma
      .$transaction(
        (tx) => tx.notificationPreferences.update({ where: { user_id: id }, data: { digest_email: false } }),
        { timeout: 1_000 },
      )
      .then(() => 'saved', (e: Error & { code?: string }) => `${e.code} ${e.message.slice(-220)}`);
    const ms = Date.now() - t;
    const seen = await waiting();
    await other;
    await wait(300);
    note('timeout 1000, held 6000', { ms, r, seen, after: await stored(id) });
  }, 60_000);

  it('measure: a pool of two, two taps of one person on a held row, another person taps', async () => {
    const small = withLimit(2);
    const at = await server(small);
    const id = await person(true);
    const else1 = await person(true);
    const other = hold(id, true, 14_000);
    await wait(300);
    const mine = [tap(id, at), tap(id, at)];
    await wait(300);
    const them = await tap(else1, at);
    const both = await Promise.all(mine);
    await other;
    note('pool of two', { them, both });
    await small.$disconnect();
  }, 90_000);
});
