/**
 * COMMUNITY-NAME-BE: a coach names the community. PATCH /community/workspaces/:workspaceId { name }, and the three
 * keys GET on the same path gained (named, coach, and suggested_name for the community's own coach alone).
 *
 * Every case goes over HTTP: the real controller, roles guard, feature flag guard, body check (main.ts's
 * ValidationPipe), error filter, service, repository and safety service, over the in-memory Prisma double of the
 * community safety specs. Only the sign-in is a stand-in (a header names the caller). A refusal is followed by a
 * look at the stored row: it must be byte for byte what it was.
 */
import 'reflect-metadata';
import type { AddressInfo } from 'net';
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  RequestMethod,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../../src/common/guards/client-entitlement.guard';
import { CommunityController } from '../../../src/community/community.controller';
import {
  CommunityRepository,
  DEFAULT_WORKSPACE_NAME,
} from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import {
  CommunitySafetyService,
  CONTENT_REJECTED,
} from '../../../src/community/safety/community-safety.service';
import { HttpExceptionFilter } from '../../../src/filters/http-exception.filter';
import type { PrismaService } from '../../../src/prisma.service';
import { THROTTLER_ROUTE_LIMITS } from '../../../src/throttler/throttler.config';
import { stub } from '../../utils/trial-fakes';
import { REFUSED_MATCH, REFUSED_TERM, SELF_HARM } from '../safety/crisis-text-world';
import { InMemoryPrisma, type Row } from '../safety/in-memory-prisma';

const PHOTO = 'https://example.test/sam.jpg';
const LENGTH = 'Use 2 to 60 characters.';
type Who = 'coach' | 'client' | 'team' | 'otherCoach' | 'otherClient' | 'platform';
interface Answer {
  status: number;
  body: Record<string, unknown>;
}

describe('LS step', () => {
  const flagBefore = process.env.FEATURE_COMMUNITY_API;
  let app: INestApplication;
  let base: string;
  const db = new InMemoryPrisma();
  const prisma = stub<PrismaService>(db);
  let ws: Row;
  let people: Record<Who, Row>;

  const call = async (who: Who, method: string, body?: unknown, id = ws.id): Promise<Answer> => {
    const res = await fetch(`${base}/api/community/workspaces/${String(id)}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-user': String(people[who].id) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const read = (who: Who, id = ws.id) => call(who, 'GET', undefined, id);
  const rename = (who: Who, name: unknown, id = ws.id) => call(who, 'PATCH', { name }, id);
  /** Runs the call and shows that no community's row changed in any column. */
  const changesNothing = async (run: () => Promise<Answer>): Promise<Answer> => {
    const before = structuredClone(db.table('communityWorkspace'));
    const answer = await run();
    expect(db.table('communityWorkspace')).toEqual(before);
    return answer;
  };
  const community = (coach: Row, extra: Row = {}) =>
    db.seed('communityWorkspace', {
      coach_id: coach.id,
      name: DEFAULT_WORKSPACE_NAME,
      slug: `coach-${String(coach.id)}`,
      description: null,
      dm_enabled_default: true,
      archived_at: null,
      ...extra,
    });
  const joins = (space: Row, person: Row, role: string) =>
    db.seed('communityMembership', {
      workspace_id: space.workspace_id,
      cohort_id: space.id,
      user_id: person.id,
      status: 'active',
      role,
    });

  beforeAll(async () => {
    const signedIn: CanActivate = {
      canActivate(ctx: ExecutionContext) {
        const req = ctx.switchToHttp().getRequest<{
          headers: Record<string, string>;
          user?: Row;
        }>();
        req.user = db.table('user').find((u) => u.id === req.headers['x-test-user']);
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
            prisma,
            new CommunityRepository(prisma),
            new CommunitySafetyService(prisma),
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
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app?.close();
    if (flagBefore === undefined) delete process.env.FEATURE_COMMUNITY_API;
    else process.env.FEATURE_COMMUNITY_API = flagBefore;
  });

  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    for (const name of Object.keys(db.tables)) delete db.tables[name];
    const person = (role: string, name: string, coach: Row | null, extra: Row = {}) =>
      db.seed('user', { role, name, coach_id: coach?.id ?? null, deleted_at: null, ...extra });
    const coach = person('coach', 'Sam Rivera', null, {
      email: 'sam@example.test',
      profile: { avatar_url: PHOTO },
      coach_profile: { business_name: "Sam's Strength Club" },
    });
    const otherCoach = person('coach', 'Lee Park', null);
    people = {
      coach,
      otherCoach,
      client: person('student', 'Ana Diaz', coach),
      team: person('coach', 'Kim Moss', null),
      otherClient: person('student', 'Jo Reed', otherCoach),
      platform: person('owner', 'Pat Hill', null),
    };
    ws = community(coach);
    const space = db.seed('communityCohort', { workspace_id: ws.id, name: 'Everyone' });
    joins(space, people.client, 'student');
    joins(space, people.team, 'assistant');
    community(otherCoach);
  });

  it.each<[string, string | null, string | null]>([
    ['none', null, null],
    ['empty', '', null],
    ['tabs, breaks and wide spaces', ' \t\n\u00a0\u3000 ', null],
    ['an address', 'sam@example.test', null],
    ['an address in capitals', 'SAM@EXAMPLE.TEST', null],
    ['an address with a plus', 'sam+tgp@example.test', null],
    ['an address in brackets', 'Sam (sam@example.test)', null],
    ['an address after the last name', 'Sam Rivera sam@example.test', null],
    ['an address with spaces round it', '  sam@example.test  ', null],
    ['a real name with an at sign', 'S@m Rivera', 'S@m'],
    ['a handle', '@samlifts', '@samlifts'],
    ['the word Member as a real name', 'Member', 'Member'],
    ['first and last', ' Sam   Rivera ', 'Sam'],
    ['one name', 'Sam', 'Sam'],
    ['Arabic', '\u0633\u0627\u0645\u064a \u0639\u0644\u064a', '\u0633\u0627\u0645\u064a'],
  ])('FIRST %s', async (_w, name, first) => {
    people.coach.name = name;
    for (const who of ['client', 'team', 'platform', 'coach'] as const) {
      const r = await read(who);
      expect(r.status).toBe(200);
      expect(r.body.coach).toEqual({ id: people.coach.id, first_name: first, photo_url: PHOTO });
    }
    const saved = await rename('coach', 'Strength Club');
    expect((saved.body.coach as Row).first_name).toBe(first);
  });

  it.each<[string, string]>([
    [
      'Arabic with marks and a direction mark',
      '\u0646\u0627\u062f\u064a \u0627\u0644\u0642\u064f\u0648\u0651\u0629 \u200f24',
    ],
    ['Persian with a joiner', '\u0645\u06cc\u200c\u062f\u0648\u0645'],
    ['Hindi', '\u0936\u0915\u094d\u0924\u093f \u0915\u094d\u0932\u092c'],
    ['Korean', '\ud5ec\uc2a4 \ud074\ub7fd'],
    ['Korean in letters', '\u1112\u1166\u11af\u1109\u1173'],
    ['Thai', '\u0e1f\u0e34\u0e15\u0e40\u0e19\u0e2a'],
    ['Chinese', '\u5065\u8eab'],
    ['accents in parts', 'Cafe\u0301 Fuerza'],
    ['a joined family', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}'],
    ['a skin tone', '\u{1F4AA}\u{1F3FD}'],
    ['a keycap', '1\ufe0f\u20e3'],
    ['the flag of Wales', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}'],
    ['a heart', '\u2764\ufe0f'],
    ['signs', "24/7 & Co. - 'Sam's' #1"],
    ['60 characters', '\u5065'.repeat(60)],
  ])('PASS %s', async (_w, name) => {
    expect(await rename('coach', name)).toMatchObject({ status: 200, body: { name } });
    people.coach.coach_profile = { business_name: name };
    expect((await read('coach')).body.suggested_name).toBe(name);
  });

  it.each<[string, string]>([
    ['first half alone', '\ud83d\ud83d'],
    ['second half alone', '\udcaa\udcaa'],
    ['halves the wrong way round', 'Club \udcaa\ud83d'],
    ['first half at the front', '\ud83d Club'],
    ['half of a joined picture', 'Fit \u{1F468}\u200d\ud83d'],
    ['unseen: joiners', '\u200d\u200d\u200c'],
    ['unseen: direction marks', '\u200e\u200f\u202a\u202c'],
    ['unseen: variation marks', '\ufe0f\ufe0f'],
    ['unseen: accents alone', '\u0301\u0301'],
    ['unseen between spaces', ' \u200b \u200b '],
    ['unseen and long', '\u200b'.repeat(60)],
    ['unseen and very long', '\u200b'.repeat(30_000)],
  ])('REFUSE %s', async (_w, name) => {
    const t0 = Date.now();
    const r = await changesNothing(() => rename('coach', name));
    expect([r.status, r.body.message]).toEqual([400, [LENGTH]]);
    expect(Date.now() - t0).toBeLessThan(500);
    people.coach.coach_profile = { business_name: name };
    expect((await read('coach')).body.suggested_name).toBeNull();
  });

  it('GONE the row disappears between the look and the write: no 500', async () => {
    const real = CommunitySafetyService.prototype.screenText;
    const spy = jest
      .spyOn(CommunitySafetyService.prototype, 'screenText')
      .mockImplementation(function (this: CommunitySafetyService, ...a: Parameters<typeof real>) {
        db.table('communityWorkspace').splice(db.table('communityWorkspace').indexOf(ws), 1);
        return real.apply(this, a);
      });
    const r = await rename('coach', 'Strength Club');
    spy.mockRestore();
    expect(r.status).toBe(409);
  });
});
