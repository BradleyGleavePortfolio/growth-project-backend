/**
 * STORE-LINKS-2-BE: a tap on "turn off" in an old email, in the seconds in
 * which the nightly job is finishing the deletion of that person's account.
 * Real Postgres, the real job (its storage step is held open here) and the
 * real page: the tap answers the calm page, never an error, and nothing is
 * stored for the account that is going.
 *
 * Runs in the rls-live-tests job on a copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { AccountDeletionBillingService } from '../../src/account-deletion/account-deletion.billing';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import type { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import type { AccountDeletionVendorsService } from '../../src/account-deletion/account-deletion.vendors';
import type { AppleTokenRevocationService } from '../../src/account-deletion/apple-token-revocation.service';
import { AuditService } from '../../src/audit/audit.service';
import { signUnsubscribeToken } from '../../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { NotificationsService as Broken } from '../../src/notifications/lsbreak-notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { renderDigestUnsubscribePage } from '../../src/public-pages/public-pages.html';
import type { SupabaseService } from '../../src/supabase/supabase.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('unsubscribe-during-deletion: CI=true but no TEST_DATABASE_URL.');
}

const CALM = renderDigestUnsubscribePage('done');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(DB_URL ? describe : describe.skip)('a tap on the email link during the deletion', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const jobs = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const secret = process.env.RECENT_AUTH_SECRET;
  let app: INestApplication;
  let base = '';

  beforeAll(async () => {
    process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
    const audit = new AuditService(prisma);
    const mod = await Test.createTestingModule({
      controllers: [DigestUnsubscribeController],
      providers: [
        { provide: NotificationsService, useValue: new Broken(prisma, audit) },
      ],
    }).compile();
    app = mod.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    await jobs.$disconnect();
    if (secret === undefined) delete process.env.RECENT_AUTH_SECRET;
    else process.env.RECENT_AUTH_SECRET = secret;
  });

  async function person(withRow: boolean): Promise<string> {
    const id = randomUUID();
    const asked = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Leaving',
        deletion_requested_at: asked,
        deletion_confirmed_at: asked,
      },
    });
    if (withRow) await prisma.notificationPreferences.create({ data: { user_id: id } });
    return id;
  }

  /** The real job; it stands still in its storage step until `finish` (or `fail`) is called. */
  async function deletionUnderWay(userId: string) {
    let finish: () => void = () => undefined;
    let fail: (err: Error) => void = () => undefined;
    const held = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    let reached: () => void = () => undefined;
    const open = new Promise<void>((resolve) => (reached = resolve));
    const service = new AccountDeletionService(
      jobs,
      stub<AuditService>({ write: async () => undefined }),
      new ConfigService({}),
      stub<SupabaseService>({
        getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }),
      }),
      stub<AppleTokenRevocationService>({}),
      stub<AccountDeletionStorageService>({
        collect: async () => [],
        withoutRetainedMedia: async () => [],
        purge: async () => {
          reached();
          await held;
          return { removed: 0 };
        },
      }),
      stub<AccountDeletionBillingService>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
      }),
      stub<AccountDeletionVendorsService>({
        collect: async () => ({ vendors: [], email: null, stripe_customer_ids: [] }),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    const done = service.finalizeUserDeletion(userId, { mode: 'cron' }).then(
      (r) => r.outcome,
      (err: Error) => err.message,
    );
    await Promise.race([open, done.then((r) => Promise.reject(new Error(`the job ended: ${r}`)))]);
    return { finish, fail, done };
  }

  async function tap(userId: string) {
    const token = encodeURIComponent(signUnsubscribeToken(userId, 'digest'));
    const started = Date.now();
    const res = await fetch(`${base}/email/unsubscribe?t=${token}`, { method: 'POST' });
    const calm = (await res.text()) === CALM;
    return { status: res.status, calm, ms: Date.now() - started };
  }

  async function stored(userId: string) {
    await wait(100); // the audit row is written after the answer
    return {
      rows: await prisma.notificationPreferences.count({ where: { user_id: userId } }),
      audits: await prisma.auditLog.count({ where: { target_id: userId } }),
    };
  }

  const PEOPLE: Array<[string, boolean]> = [
    ['no preferences row yet', false],
    ['a preferences row', true],
  ];

  it.each(PEOPLE)(
    '%s, and the job needs longer than the tap waits: the calm page, nothing stored',
    async (_name, withRow) => {
      const id = await person(withRow);
      const job = await deletionUnderWay(id);
      const answer = await Promise.race([tap(id), wait(8_000)]);
      job.finish();
      expect(await job.done).toBe('finalized');
      expect(answer).toMatchObject({ status: 200, calm: true });
      expect(await stored(id)).toEqual({ rows: 0, audits: 0 });
    },
    30_000,
  );

  it.each(PEOPLE)(
    '%s, and the job ends while the tap waits: the calm page, nothing stored',
    async (_name, withRow) => {
      const id = await person(withRow);
      const job = await deletionUnderWay(id);
      const tapped = tap(id);
      await wait(400);
      job.finish();
      expect(await job.done).toBe('finalized');
      expect(await tapped).toMatchObject({ status: 200, calm: true });
      expect(await stored(id)).toEqual({ rows: 0, audits: 0 });
    },
    30_000,
  );

  it.each(PEOPLE)(
    '%s, and the job fails while the tap waits: the person is still there and the choice is saved',
    async (_name, withRow) => {
      const id = await person(withRow);
      const job = await deletionUnderWay(id);
      const tapped = tap(id);
      await wait(400);
      job.fail(new Error('storage is away'));
      expect(await job.done).toBe('storage is away');
      expect(await tapped).toMatchObject({ status: 200, calm: true });
      expect(await stored(id)).toEqual({ rows: 1, audits: 1 });
      const row = await prisma.notificationPreferences.findUnique({ where: { user_id: id } });
      expect(row?.digest_email).toBe(false);
    },
    30_000,
  );

  it('the job fails after the tap has stopped waiting: nothing is saved, and one line without the id says so', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const id = await person(true);
      const job = await deletionUnderWay(id);
      const answer = await tap(id);
      job.fail(new Error('storage is away'));
      expect(await job.done).toBe('storage is away');
      expect(answer).toMatchObject({ status: 200, calm: true });
      expect(await stored(id)).toEqual({ rows: 1, audits: 0 });
      const lines = warned.mock.calls
        .map((args) => args.map(String).join(' '))
        .filter((line) => line.includes('email unsubscribe'));
      expect(lines).toEqual([
        'email unsubscribe: the account was held for longer than 2 seconds, digest_email was not saved',
      ]);
      expect(JSON.stringify(warned.mock.calls)).not.toContain(id);
    } finally {
      warned.mockRestore();
    }
  }, 30_000);

  it.each([
    ['the first save of that person', false],
    ['a change of the row', true],
  ])(
    '%s is held open for six seconds by another request: the tap waits for it and the choice is saved',
    async (_name, withRow) => {
      const id = await person(withRow);
      let saved: () => void = () => undefined;
      const open = new Promise<void>((resolve) => (saved = resolve));
      const other = jobs.$transaction(
        async (tx) => {
          if (withRow) {
            await tx.notificationPreferences.update({
              where: { user_id: id },
              data: { message_push: false },
            });
          } else {
            await tx.notificationPreferences.create({ data: { user_id: id, message_push: false } });
          }
          saved();
          await wait(6_000);
        },
        { timeout: 20_000 },
      );
      await open;
      const answer = await tap(id);
      await other;
      expect(answer).toMatchObject({ status: 200, calm: true });
      expect(answer.ms).toBeGreaterThan(5_500);
      expect(await stored(id)).toEqual({ rows: 1, audits: 1 });
      const row = await prisma.notificationPreferences.findUnique({ where: { user_id: id } });
      expect(row).toMatchObject({ digest_email: false, message_push: false });
    },
    30_000,
  );

  it('the wait limit ends with the tap: the connection goes back to the others without it', async () => {
    const url = new URL(DB_URL ?? '');
    url.searchParams.set('connection_limit', '1');
    const one = new PrismaService({ datasources: { db: { url: url.href } } });
    const limit = async () => {
      const [row] = await one.$queryRaw<Array<{ limit: string }>>`
        SELECT current_setting('lock_timeout') AS "limit"`;
      return row.limit;
    };
    try {
      const before = await limit();
      const living = await person(true);
      const service = new Broken(one, new AuditService(one));
      const from = { ip: null, userAgent: null, actorRole: 'email_unsubscribe_link' };
      expect(await service.turnEmailOff(living, 'digest_email', from)).toBe(true);
      expect(await limit()).toBe(before);
      expect(await service.turnEmailOff(randomUUID(), 'digest_email', from)).toBe(false);
      expect(await limit()).toBe(before);
    } finally {
      await one.$disconnect();
    }
  }, 30_000);

  it('an ordinary change to the account at the same instant does not hold the tap back', async () => {
    const id = await person(false);
    let close: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (close = resolve));
    let changed: () => void = () => undefined;
    const open = new Promise<void>((resolve) => (changed = resolve));
    const other = jobs.$transaction(
      async (tx) => {
        await tx.user.update({ where: { id }, data: { name: 'Still here' } });
        changed();
        await held;
      },
      { timeout: 20_000 },
    );
    await open;
    const answer = await tap(id);
    close();
    await other;
    expect(answer).toMatchObject({ status: 200, calm: true });
    expect(answer.ms).toBeLessThan(1_500);
    expect(await stored(id)).toEqual({ rows: 1, audits: 1 });
  }, 30_000);

  it('two and five first taps at once, five kinds of email: every answer is calm and every choice is saved', async () => {
    const kinds = [
      'digest',
      'nudge_missed_checkin',
      'nudge_practice_paused',
      'nudge_onboarding_abandoned',
      'nudge_inactive',
    ] as const;
    const same = await person(false);
    const two = await Promise.all([tap(same), tap(same)]);
    expect(two.map((t) => t.status)).toEqual([200, 200]);
    expect((await stored(same)).rows).toBe(1);

    const id = await person(false);
    const five = await Promise.all(
      kinds.map((kind) =>
        fetch(`${base}/email/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(id, kind))}`, {
          method: 'POST',
        }),
      ),
    );
    expect(five.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await stored(id)).toEqual({ rows: 1, audits: 5 });
    const row = await prisma.notificationPreferences.findUnique({ where: { user_id: id } });
    expect(row).toMatchObject({
      digest_email: false,
      nudge_missed_checkin_email: false,
      nudge_practice_paused_email: false,
      nudge_onboarding_abandoned_email: false,
      nudge_inactive_email: false,
    });
  }, 30_000);
});
