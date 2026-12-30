// NAMES-OPT-IN (the owner, 12-30: "if they opt in + agree to show their name"): GET /community/me full_name_choice and
// PUT /community/me/full-name { show }. Off for everybody, old accounts too; the answer is about the coach the client
// has now and ends with every change of coach (20270502015850), so a client who comes back is asked again; names are
// read, not copied, so what was written before an answer follows it. Over HTTP on the replayed migration chain: the real controller, roles guard, body check, service
// and rule (app.community_can_access); only the sign-in is a stand-in (a header names the caller).
import 'reflect-metadata';
import type { AddressInfo } from 'net';
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { CommunityController } from '../../src/community/community.controller';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { fullNamesFor } from '../../src/community/community-space-access';
import { setFullNameChoice } from '../../src/community/full-name-choice';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-full-name-choice-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

// X's community has a space for all of the clients; Y's has only a space of chosen members.
const NAME = {
  X: 'Xena Coach',
  Y: 'Yuri Coach',
  ivy: '  Ivy Mae  Stone ',
  oscar: 'Oscar Reed',
  one: 'Cher',
  address: 'dana@example.test',
  blank: ' ',
  banned: 'Bea Holt',
  yara: 'Yara Finch',
  alone: 'Al Nocoach',
};
type Who = keyof typeof NAME;
const COACH: Partial<Record<Who, 'X' | 'Y'>> = {
  ivy: 'X',
  oscar: 'X',
  one: 'X',
  address: 'X',
  blank: 'X',
  banned: 'X',
  yara: 'Y',
};
const PEOPLE = Object.keys(NAME) as Who[];
const MISSING = { code: 'community.full_name.nothing_to_choose' };

(DB_URL ? describe : describe.skip)('a client says who reads the full name', () => {
  const flag = process.env.FEATURE_COMMUNITY_API;
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Who, string>;
  const ws = { X: randomUUID(), Y: randomUUID() };
  const all = randomUUID();
  let app: INestApplication;
  let base: string;

  const call = async (who: Who, method: 'GET' | 'PUT', path: string, body?: unknown) => {
    const res = await fetch(`${base}/community/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-user': id[who] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const choice = async (who: Who) => {
    const { status, body } = await call(who, 'GET', 'me');
    expect(status).toBe(200);
    return body.full_name_choice;
  };
  /** The mark of the question as it stands now; 'none' where there is no question. */
  const markOf = async (who: Who): Promise<string> =>
    ((await choice(who)) as { mark: string } | undefined)?.mark ?? 'none';
  const answer = async (who: Who, show: unknown, mark?: unknown) =>
    call(who, 'PUT', 'me/full-name', { show, mark: mark === undefined ? await markOf(who) : mark });
  const stored = (who: Who) =>
    prisma.user.findUniqueOrThrow({
      where: { id: id[who] },
      select: { full_name_shown: true, full_name_coach_id: true },
    });
  /** Whether Ivy, another client of X, may read `who`'s full name in X's space, and in X's Hall. */
  const readByIvy = async (who: Who) => {
    const full = await fullNamesFor(db, id.ivy, ws.X, [
      [all, id[who]],
      [null, id[who]],
    ]);
    return [full(all, id[who]), full(null, id[who])];
  };

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    for (const k of PEOPLE) {
      const coach = COACH[k];
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`full-name-${id[k]}@example.test`}, ${NAME[k]},
          ${k === 'X' || k === 'Y' ? 'coach' : 'student'}::"Role", ${coach ? id[coach] : null})`;
    }
    for (const c of ['X', 'Y'] as const) {
      await prisma.communityWorkspace.create({
        data: { id: ws[c], coach_id: id[c], name: 'RLS', slug: `full-name-${ws[c]}` },
      });
    }
    await prisma.communityCohort.create({
      data: { id: all, workspace_id: ws.X, name: 'Everyone', visibility: 'clients' },
    });
    await prisma.communityCohort.create({
      data: { workspace_id: ws.Y, name: 'Some', visibility: 'members' },
    });
    await prisma.communityWorkspaceBan.create({
      data: { workspace_id: ws.X, user_id: id.banned, banned_by_id: id.X },
    });
    const signedIn: CanActivate = {
      async canActivate(ctx: ExecutionContext) {
        const req = ctx
          .switchToHttp()
          .getRequest<{ headers: Record<string, string>; user?: unknown }>();
        req.user = await prisma.user.findUnique({ where: { id: req.headers['x-test-user'] } });
        if (!req.user) throw new UnauthorizedException();
        return true;
      },
    };
    const ref = await Test.createTestingModule({
      controllers: [CommunityController],
      providers: [
        {
          provide: CommunityService,
          useValue: new CommunityService(
            db,
            new CommunityRepository(db),
            new CommunitySafetyService(db),
          ),
        },
        { provide: APP_GUARD, useValue: signedIn },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(signedIn)
      .overrideGuard(ClientEntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    if (flag === undefined) delete process.env.FEATURE_COMMUNITY_API;
    else process.env.FEATURE_COMMUNITY_API = flag;
  });

  it('off for everybody, and not yet asked; a yes, then a no, on the server for every phone', async () => {
    const oscar = { first_name: 'Oscar', full_name: 'Oscar Reed', mark: await markOf('oscar') };
    expect(await choice('oscar')).toEqual({ on: false, asked: false, ...oscar });
    expect(await readByIvy('oscar')).toEqual([false, false]);

    expect(await answer('oscar', true)).toEqual({
      status: 200,
      body: { on: true, asked: true, ...oscar },
    });
    expect(await choice('oscar')).toEqual({ on: true, asked: true, ...oscar });
    expect(await readByIvy('oscar')).toEqual([true, true]);

    expect((await answer('oscar', false)).body).toEqual({ on: false, asked: true, ...oscar });
    expect(await choice('oscar')).toEqual({ on: false, asked: true, ...oscar });
    expect(await readByIvy('oscar')).toEqual([false, false]);
  });

  it('a first "no" is remembered too, and the names are the ones other people read', async () => {
    expect((await answer('ivy', false)).body).toEqual({
      on: false,
      asked: true,
      first_name: 'Ivy',
      full_name: 'Ivy Mae  Stone',
      mark: await markOf('ivy'),
    });
  });

  it.each(['X', 'one', 'address', 'blank', 'banned', 'yara', 'alone'] as const)(
    'nothing to choose for %s: /me says nothing and an answer is refused, nothing stored',
    async (who) => {
      expect(await choice(who)).toBeUndefined();
      const { status, body } = await answer(who, true);
      expect({ status, body }).toMatchObject({ status: 404, body: MISSING });
      expect(await stored(who)).toEqual({ full_name_shown: false, full_name_coach_id: null });
    },
  );

  it.each([
    ['the word "false"', 'false'],
    ['a number', 1],
    ['nothing', undefined],
    ['null', null],
  ])('an answer that is %s is no answer', async (_what, show) => {
    const before = await stored('oscar');
    expect((await answer('oscar', show)).status).toBe(400);
    expect(await stored('oscar')).toEqual(before);
  });

  it('an answer says which question it is to: without a mark, or with the one of somebody else, nothing is stored', async () => {
    const before = await stored('oscar');
    expect((await call('oscar', 'PUT', 'me/full-name', { show: true })).status).toBe(400);
    expect((await answer('oscar', true, 7)).status).toBe(400);
    for (const mark of ['', await markOf('ivy')])
      expect(await answer('oscar', true, mark)).toMatchObject({ status: 404, body: MISSING });
    expect(await stored('oscar')).toEqual(before);
  });

  describe('the answer ends with every change of coach', () => {
    type Db = Pick<PrismaClient, 'user'>;
    const move = (to: 'X' | 'Y' | null, tx: Db = prisma) =>
      tx.user.update({ where: { id: id.oscar }, data: { coach_id: to && id[to] } });
    const NONE = { full_name_shown: false, full_name_coach_id: null };
    beforeAll(async () => {
      await prisma.communityCohort.create({
        data: { workspace_id: ws.Y, name: 'Everyone', visibility: 'clients' },
      });
    });
    beforeEach(async () => {
      await move('X');
      expect((await answer('oscar', true)).body).toMatchObject({ on: true, asked: true });
      expect(await readByIvy('oscar')).toEqual([true, true]);
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        'to another coach and back',
        async () => {
          await move('Y');
          expect(await choice('oscar')).toMatchObject({ on: false, asked: false });
          const yara = await fullNamesFor(db, id.yara, ws.Y, [[null, id.oscar]]);
          expect(yara(null, id.oscar)).toBe(false);
          expect(await readByIvy('oscar')).toEqual([false, false]);
          await move('X');
        },
      ],
      [
        'to none and back to the same coach',
        async () => {
          await move(null);
          expect(await choice('oscar')).toBeUndefined();
          await move('X');
        },
      ],
      [
        'to none and back in one step',
        () =>
          prisma.$transaction(async (tx) => {
            await move(null, tx);
            await move('X', tx);
          }),
      ],
      [
        'all clients moved at once, and back',
        async () => {
          const both = { id: { in: [id.oscar, id.ivy] } };
          await prisma.user.updateMany({ where: both, data: { coach_id: id.Y } });
          await prisma.user.updateMany({ where: both, data: { coach_id: id.X } });
        },
      ],
      [
        'a write that gives the coach back and says yes in the same breath',
        async () => {
          await move(null);
          await prisma.user.update({
            where: { id: id.oscar },
            data: { coach_id: id.X, full_name_shown: true, full_name_coach_id: id.X },
          });
        },
      ],
    ])('%s: off, asked again, and a new yes counts', async (_what, change) => {
      await change();
      expect(await stored('oscar')).toEqual(NONE);
      expect(await choice('oscar')).toMatchObject({ on: false, asked: false });
      expect(await readByIvy('oscar')).toEqual([false, false]);
      await answer('oscar', true);
      expect(await readByIvy('oscar')).toEqual([true, true]);
    });

    it('the coach changed while the question was open: the tap counts for nobody, and the client is asked anew', async () => {
      const mark = await markOf('oscar');
      await move('Y');
      expect(await answer('oscar', true, mark)).toMatchObject({ status: 404, body: MISSING });
      expect(await stored('oscar')).toEqual(NONE);
      expect(await choice('oscar')).toMatchObject({ on: false, asked: false });
      expect((await answer('oscar', true)).status).toBe(200);
    });

    it('the coach changes between the check of the question and the write: nothing is stored', async () => {
      const between = prisma.$extends({
        query: {
          user: {
            async updateMany({ args, query }) {
              await move('Y');
              return query(args);
            },
          },
        },
      });
      const mark = await markOf('oscar');
      await expect(
        setFullNameChoice(stub<PrismaService>(between), id.oscar, { show: true, mark }),
      ).rejects.toMatchObject({ response: MISSING });
      expect(await stored('oscar')).toEqual(NONE);
    });

    it('the tap and the change of coach at the same moment, 40 times: never a yes for the new coach', async () => {
      for (let i = 0; i < 40; i += 1) {
        const mark = await markOf('oscar');
        const to = i % 2 ? 'X' : 'Y';
        const tap = answer('oscar', true, mark);
        await new Promise((r) => setTimeout(r, i % 8));
        await Promise.all([tap, move(to)]);
        expect(await stored('oscar')).toEqual(NONE);
      }
    });

    it('a "no" ends too, so a client who comes back is asked', async () => {
      await answer('oscar', false);
      await move(null);
      await move('X');
      expect(await choice('oscar')).toMatchObject({ on: false, asked: false });
    });

    it('the account of the coach is gone: nothing is left of the answer', async () => {
      const gone = randomUUID();
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role")
        VALUES (${gone}, ${randomUUID()}, ${`full-name-${gone}@example.test`}, 'Gone Coach', 'coach'::"Role")`;
      await prisma.user.update({ where: { id: id.oscar }, data: { coach_id: gone } });
      const yes = { full_name_shown: true, full_name_coach_id: gone };
      await prisma.user.update({ where: { id: id.oscar }, data: yes });
      expect(await stored('oscar')).toEqual(yes);
      await prisma.user.delete({ where: { id: gone } });
      expect(await stored('oscar')).toEqual(NONE);
    });

    it('the same coach written again, another field, or a change that was taken back: it stands', async () => {
      await move('X');
      await prisma.user.updateMany({ where: { coach_id: id.X }, data: { coach_id: id.X } });
      await prisma.user.update({ where: { id: id.oscar }, data: { name: NAME.oscar } });
      await expect(
        prisma.$transaction(async (tx) => {
          await move(null, tx);
          throw new Error('taken back');
        }),
      ).rejects.toThrow('taken back');
      expect(await choice('oscar')).toMatchObject({ on: true, asked: true });
      expect(await readByIvy('oscar')).toEqual([true, true]);
    });
  });

  it('the coach reads everybody in full whatever they answered', async () => {
    const full = await fullNamesFor(db, id.X, ws.X, [
      [all, id.ivy],
      [all, id.oscar],
    ]);
    expect([full(all, id.ivy), full(all, id.oscar)]).toEqual([true, true]);
  });
});
