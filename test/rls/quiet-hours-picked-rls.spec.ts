/**
 * QUIET-ZERO (owner #DYN-E121) on real Postgres, migration 20270502017200: nobody has quiet hours unless they picked
 * them. The real NotificationsService, MessageReceivedEmitter and PushDeliveryService; only the service that rings the
 * phones is stood in for. Every person's own clock reads 23:00 to 23:59 now, where no push rang before.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import type { ExpoPushMessage } from 'expo-server-sdk';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationKind } from '../../src/notifications/notification-kind';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('quiet-hours-picked-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const MIGRATION = join(__dirname, '../../prisma/migrations/20270502017200_quiet_hours_enabled');
/** A zone without summer time where the clock reads 23 now ("Etc/GMT" itself counts as no zone: then 22). */
const EAST = ((23 - new Date().getUTCHours() + 36) % 24) - 12;
const NIGHT_ZONE = EAST === 0 ? 'Etc/GMT+1' : `Etc/GMT${EAST > 0 ? '-' : '+'}${Math.abs(EAST)}`;
const PICKED = { quiet_hours_enabled: true, quiet_hours_start: '21:45', quiet_hours_end: '06:30' };

(DB_URL ? describe : describe.skip)('QUIET-ZERO on Postgres', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const rung: unknown[] = [];
  const phones = new PushDeliveryService(
    prisma,
    stub<never>({
      send: async (all: ExpoPushMessage[]) => {
        rung.push(...all.map((m) => m.to));
        return all.map(() => ({ status: 'ok', id: randomUUID() }));
      },
      getReceipts: async () => ({}),
    }),
  );
  phones.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, phones);
  const emitter = new MessageReceivedEmitter(notifications);

  const person = async (prefs: Record<string, unknown> | null = {}) => {
    const id = randomUUID();
    const token = `ExponentPushToken[${randomBytes(11).toString('hex')}]`;
    const email = `quiet-${id}@example.com`;
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Maya', role: 'student', expo_push_token: token },
    });
    const zone = { timezone: NIGHT_ZONE, timezone_updated_at: new Date() };
    if (prefs) {
      await prisma.notificationPreferences.create({ data: { user_id: id, ...zone, ...prefs } });
    }
    return { id, rings: () => rung.filter((to) => to === token).length };
  };
  const message = (id: string) =>
    emitter.emit(id, { senderName: 'Coach Kim', threadId: id, senderId: randomUUID() });
  const row = (user_id: string) => prisma.pushOutbox.findFirstOrThrow({ where: { user_id } });
  const saved = (user_id: string) =>
    prisma.notificationPreferences.findUniqueOrThrow({ where: { user_id } });
  const run = async (file: string) => {
    const sql = readFileSync(join(MIGRATION, file), 'utf8').replace(/^--.*$/gm, '');
    await prisma.$transaction(
      sql
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => prisma.$executeRawUnsafe(s)),
    );
  };

  beforeAll(() => {
    for (const level of ['warn', 'error', 'log'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it('the column: no for everybody, no row rewritten, and it can be taken back and run again', async () => {
    const old = await person({ quiet_hours_start: '20:00', quiet_hours_end: '09:00' });
    await run('down.sql');
    await run('migration.sql');
    await run('migration.sql');
    expect(await saved(old.id)).toMatchObject({
      quiet_hours_enabled: false,
      quiet_hours_start: '20:00',
      quiet_hours_end: '09:00',
    });
    const column = await prisma.$queryRaw`
      SELECT is_nullable::text AS nullable, column_default::text AS value FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'NotificationPreferences' AND column_name = 'quiet_hours_enabled'`;
    expect(column).toEqual([{ nullable: 'NO', value: 'false' }]);
    // The server before writes its rows without it.
    const next = await person(null);
    await prisma.$executeRaw`INSERT INTO "NotificationPreferences" (id, user_id) VALUES (${randomUUID()}, ${next.id})`;
    expect((await saved(next.id)).quiet_hours_enabled).toBe(false);
  });

  it('only the person themselves reads or changes it through the row rules', async () => {
    const [mine, other] = [await person(PICKED), await person()];
    const as = (reader: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$queryRaw`SELECT set_config('app.current_user_id', ${reader}, true)`;
        const seen: unknown[] =
          await tx.$queryRaw`SELECT quiet_hours_enabled AS on FROM "NotificationPreferences" WHERE user_id = ${mine.id}`;
        return seen;
      });
    expect(await as(other.id).catch(() => [])).toEqual([]);
    const changed = await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$queryRaw`SELECT set_config('app.current_user_id', ${other.id}, true)`;
        return tx.$executeRaw`UPDATE "NotificationPreferences" SET quiet_hours_enabled = false WHERE user_id = ${mine.id}`;
      })
      .catch(() => 0);
    expect(changed).toBe(0);
    expect((await saved(mine.id)).quiet_hours_enabled).toBe(true);
  });

  it('GET and PATCH: off by default, on with both times, refused with the same time twice, off alone', async () => {
    const fresh = await person(null);
    expect(await notifications.getPreferences(fresh.id)).toMatchObject({
      quiet_hours_enabled: false,
    });
    await notifications.updatePreferences(fresh.id, PICKED);
    expect(await notifications.getPreferences(fresh.id)).toMatchObject(PICKED);
    await expect(
      notifications.updatePreferences(fresh.id, { ...PICKED, quiet_hours_start: '06:30' }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'QUIET_HOURS_SAME' } });
    expect(await saved(fresh.id)).toMatchObject(PICKED);
    await notifications.updatePreferences(fresh.id, { quiet_hours_enabled: false });
    expect(await saved(fresh.id)).toMatchObject({ ...PICKED, quiet_hours_enabled: false });
  });

  it('a message at night rings at once; with hours picked the push waits, and rings when they are turned off', async () => {
    const [anybody, picked] = [await person(), await person(PICKED)];
    await message(anybody.id);
    await message(picked.id);
    await phones.sweep();
    expect([anybody.rings(), picked.rings()]).toEqual([1, 0]);
    const waits = await row(picked.id);
    expect(waits).toMatchObject({ status: 'pending', deferred_reason: 'quiet_hours' });
    expect(waits.not_before.toLocaleTimeString('en-GB', { timeZone: NIGHT_ZONE })).toBe('06:30:00');
    expect(
      await prisma.notification.count({ where: { user_id: picked.id, channel: 'inapp' } }),
    ).toBe(1);

    await notifications.updatePreferences(picked.id, { quiet_hours_enabled: false });
    await phones.sweep();
    expect(picked.rings()).toBe(1);
  });

  it('what the server before is holding tonight goes with the first sweep, once; a reminder of TGP waits for 8 am', async () => {
    const nobody = [await person(null), await person(), await person()];
    const picked = await person(PICKED);
    const inAnHour = new Date(Date.now() + 60 * 60_000);
    const held = (user_id: string, kind: string, created_at = new Date()) =>
      prisma.pushOutbox.create({
        data: {
          ...{ user_id, kind, title: 'T', body: 'B', data: {}, collapse_key: user_id },
          ...{
            created_at,
            not_before: inAnHour,
            deferred_reason: 'quiet_hours',
            time_zone: NIGHT_ZONE,
          },
        },
      });
    for (const p of [nobody[0], nobody[1], picked]) await held(p.id, 'message_received');
    await held(nobody[2].id, NotificationKind.TRIAL_ENDING);
    const old = await person();
    await held(old.id, 'message_received', new Date(Date.now() - 25 * 60 * 60_000));
    await phones.sweep();
    await phones.sweep();
    expect([...nobody, picked, old].map((p) => p.rings())).toEqual([1, 1, 0, 0, 0]);
    expect(await row(old.id)).toMatchObject({ status: 'dropped', result_code: 'obsolete' });
    expect(await row(picked.id)).toMatchObject({
      not_before: inAnHour,
      deferred_reason: 'quiet_hours',
    });
    const reminder = await row(nobody[2].id);
    expect(reminder).toMatchObject({ status: 'pending', deferred_reason: 'daytime', attempts: 0 });
    expect(reminder.not_before.toLocaleTimeString('en-GB', { timeZone: NIGHT_ZONE })).toBe(
      '08:00:00',
    );
  });
});
