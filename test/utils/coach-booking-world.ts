/**
 * SESSIONS-REPEAT-BE: a coach books a client. The real scheduling controller
 * behind its two real guards, with the body check and the error answers of
 * src/main.ts and the real SchedulingService, on the in-memory Prisma double
 * (samAndClients) or on a real database (test/rls/coach-booking-rls.spec.ts).
 */
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import type { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { SchedulingController } from '../../src/scheduling/scheduling.controller';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { SchedulingFakeDb, asPrisma } from './scheduling-fake-db';

type Row = Record<string, unknown>;

/** What GET /scheduling/coach/bookings/dates answers, as the phone reads it. */
export interface Look {
  status: number;
  body: {
    timezone: string;
    client_time_zone: string | null;
    dates: Array<{
      start_at: string;
      end_at: string;
      state: string;
      skipped: boolean;
      taken_by: { client_name: string | null; start_at: string; end_at: string } | null;
    }>;
    code?: string;
    message?: string;
  };
}

// Friday, January 1, 2027, 10:00 in Los Angeles.
export const NOW = new Date('2027-01-01T18:00:00.000Z');
/** 9:00 in Los Angeles, `days` after Monday, January 4 (winter time until March 14). */
export const nine = (days: number) => new Date(Date.UTC(2027, 0, 4 + days, days < 69 ? 17 : 16));
export const iso = (d: Date) => d.toISOString();
export const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

/** The controller over HTTP. The token of a call is the id of who signs in, null for nobody. */
export async function openScheduling(
  prisma: PrismaService,
  userOf: (id: string) => unknown,
  audits: AuditWriteInput[],
) {
  const signIn = fakeOf<PrismaService>({
    user: {
      findUnique: async (args: { where: { supabase_id: string } }) =>
        userOf(args.where.supabase_id),
    },
    userProfile: { findUnique: async () => ({ date_of_birth: new Date('1990-01-01') }) },
    clientPurchase: { findFirst: async () => ({ id: 'purchase' }) },
  });
  const reflector = new Reflector();
  const scheduling = new SchedulingService(
    prisma,
    fakeOf<AuditService>({ write: async (row: AuditWriteInput) => void audits.push(row) }),
  );
  const module = await Test.createTestingModule({
    controllers: [SchedulingController],
    providers: [{ provide: SchedulingService, useValue: scheduling }],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(
      new JwtAuthGuard(
        signIn,
        fakeOf<JwksVerifierService>({ verify: async (token: string) => ({ sub: token }) }),
        reflector,
        fakeOf<PtmService>({ emit: () => undefined }),
      ),
    )
    .overrideGuard(ClientEntitlementGuard)
    .useValue(new ClientEntitlementGuard(signIn, reflector))
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/scheduling`;
  return {
    close: () => app.close(),
    look: async (query: string | Record<string, string>, who: string | null): Promise<Look> => {
      const res = await fetch(`${base}/coach/bookings/dates?${new URLSearchParams(query)}`, {
        headers: who ? { authorization: `Bearer ${who}` } : {},
      });
      return { status: res.status, body: await res.json() };
    },
  };
}

/**
 * Sam, a coach in Los Angeles with hours every day from 6:00 to 22:00, the
 * clients Jordan and Ana, the coach Lee with the client Bo, and the owner Olly,
 * at NOW. `look` asks what the phone asks before the press, unless `more` says
 * so: one hour of strength with Jordan on Monday, January 4 at 9:00.
 */
export async function samAndClients() {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'nextTick',
      'setImmediate',
      'queueMicrotask',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
    ],
  });
  const db = new SchedulingFakeDb();
  db.addUser({ id: 'sam', name: 'Sam', role: 'coach' });
  db.addUser({ id: 'lee', name: 'Lee', role: 'coach' });
  db.addUser({ id: 'olly', name: 'Olly', role: 'owner' });
  db.addUser({ id: 'jordan', name: 'Jordan', role: 'student', coach_id: 'sam' });
  db.addUser({ id: 'ana', name: 'Ana', role: 'student', coach_id: 'sam' });
  db.addUser({ id: 'bo', name: 'Bo', role: 'student', coach_id: 'lee' });
  const kind = { coach_id: 'sam', duration_minutes: 60 };
  db.addSessionType({ ...kind, id: 'strength', name: 'Strength' });
  db.addSessionType({ ...kind, id: 'mobility', name: 'Mobility', duration_minutes: 30 });
  db.addSessionType({ ...kind, id: 'welcome', name: 'Welcome call', is_welcome: true });
  db.addSessionType({ ...kind, id: 'old', name: 'Old', archived_at: NOW });
  db.addSessionType({ ...kind, id: 'of-lee', coach_id: 'lee', name: 'Strength' });
  for (const day of [0, 1, 2, 3, 4, 5, 6]) db.addWindow('sam', day, 6 * 60, 22 * 60);
  const audits: AuditWriteInput[] = [];
  const user = (id: string) => db.users.find((u) => u.id === id);
  const server = await openScheduling(asPrisma(db), (id) => user(id) ?? null, audits);
  return {
    db,
    audits,
    /** The stored row of a person, to change what it says. */
    user: (id: string) => user(id) ?? {},
    /** A session of Sam with Ana, one hour of strength, confirmed, unless `more` says so. */
    add: (id: string, start: Date, more: Row = {}) =>
      db.addSession({
        id,
        coach_id: 'sam',
        client_id: 'ana',
        session_type_id: 'strength',
        status: 'scheduled',
        title: 'Strength',
        start_at: start,
        end_at: plus(start, 60),
        ...more,
      }),
    dayOff: (date: string) =>
      db.addOverride({
        coach_id: 'sam',
        date,
        kind: 'holiday',
        start_minute: null,
        end_minute: null,
      }),
    look: (more: Record<string, string> = {}, who: string | null = 'sam') =>
      server.look(
        {
          client_id: 'jordan',
          session_type_id: 'strength',
          start_at: iso(nine(0)),
          count: '1',
          ...more,
        },
        who,
      ),
    ask: server.look,
    close: async () => {
      await server.close();
      jest.restoreAllMocks();
      jest.useRealTimers();
    },
  };
}
