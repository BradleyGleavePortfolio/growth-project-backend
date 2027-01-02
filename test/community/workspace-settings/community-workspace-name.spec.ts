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
import { withPictures } from '../../utils/pictures-stub';

const PHOTO = 'https://example.test/sam.jpg';
/** The pictures of the one rule (ProfilePictureService.linksFor), by person. */
const links: Record<string, string> = {};
const LENGTH = 'Use 2 to 60 characters.';
type Who = 'coach' | 'client' | 'team' | 'otherCoach' | 'otherClient' | 'platform';
interface Answer {
  status: number;
  body: Record<string, unknown>;
}

describe('COMMUNITY-NAME-BE: a coach names the community', () => {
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
          useValue: withPictures(
            new CommunityService(
              prisma,
              new CommunityRepository(prisma),
              new CommunitySafetyService(prisma),
            ),
            links,
          ).service,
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
      coach_profile: { business_name: "Sam's Strength Club" },
    });
    links[String(coach.id)] = PHOTO;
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

  describe('PATCH /community/workspaces/:workspaceId', () => {
    it('the coach renames it, and the next read of a client has the new name', async () => {
      const before = structuredClone(ws);
      expect((await read('client')).body).toMatchObject({ name: 'Community', named: false });

      const saved = await rename('coach', "Sam's Strength Club");
      expect(saved).toEqual({ status: 200, body: (await read('coach')).body });
      expect(saved.body).toMatchObject({
        id: ws.id,
        name: "Sam's Strength Club",
        named: true,
        access: 'owner',
      });

      const seen = await read('client');
      expect(seen.status).toBe(200);
      expect(seen.body).toMatchObject({
        name: "Sam's Strength Club",
        named: true,
        access: 'member',
      });
      // Nothing but the name moves: the slug stays, so no link breaks.
      const { name, updated_at: _at, ...rest } = ws;
      const { name: _name, updated_at: _before, ...was } = before;
      expect(name).toBe("Sam's Strength Club");
      expect(rest).toEqual(was);
    });

    it('it can be renamed again, and the other communities keep their names', async () => {
      await rename('coach', 'First name');
      expect((await rename('coach', 'Second name')).body.name).toBe('Second name');
      expect(db.table('communityWorkspace').map((w) => w.name)).toEqual([
        'Second name',
        'Community',
      ]);
    });

    it('the same name twice answers the same and leaves the same community', async () => {
      const first = await rename('coach', 'Strength Club');
      const rows = db.table('communityWorkspace').map(({ updated_at: _at, ...row }) => row);
      expect(await rename('coach', 'Strength Club')).toEqual(first);
      expect(db.table('communityWorkspace').map(({ updated_at: _at, ...row }) => row)).toEqual(
        rows,
      );
    });

    it.each<[string, Who]>([
      ['a client', 'client'],
      ['a team member', 'team'],
      ['the coach of another community', 'otherCoach'],
      ['a client of another coach', 'otherClient'],
      ['the platform owner', 'platform'],
    ])('%s is refused with 403, and nothing is written', async (_who, who) => {
      const refused = await changesNothing(() => rename(who, 'Taken over'));
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('community.workspace.not_coach');
      expect((await read('coach')).body.name).toBe('Community');
    });

    it('COMMUNITY-GUARDS-BE: whose coach role was taken away is refused with 403, and named again once it is back', async () => {
      people.coach.role = 'student';
      const refused = await changesNothing(() => rename('coach', 'Strength Club'));
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('community.workspace.not_coach');
      expect((await read('coach')).status).toBe(403);
      people.coach.role = 'coach';
      expect((await rename('coach', 'Strength Club')).body.name).toBe('Strength Club');
    });

    it('an unknown id is the 404 of GET', async () => {
      const unknown = randomUUID();
      const refused = await changesNothing(() => rename('coach', 'Strength Club', unknown));
      expect(refused.status).toBe(404);
      expect(refused.body.code).toBe('community.workspace.not_found');
      expect((await read('coach', unknown)).body.code).toBe(refused.body.code);
    });

    it('an id that is no id is refused before anything is read', async () => {
      expect((await changesNothing(() => rename('coach', 'Strength Club', 'x'))).status).toBe(400);
    });

    it('an archived community is refused with 409', async () => {
      ws.archived_at = new Date();
      const refused = await changesNothing(() => rename('coach', 'Strength Club'));
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('community.workspace.archived');
    });

    it('a community archived between the check and the write keeps its name, and the coach hears 409', async () => {
      const write = CommunityRepository.prototype.renameWorkspace;
      const between = jest
        .spyOn(CommunityRepository.prototype, 'renameWorkspace')
        .mockImplementationOnce(function (this: CommunityRepository, id: string, name: string) {
          Object.assign(ws, { archived_at: new Date(), name: 'Archived community' });
          return write.call(this, id, name);
        });
      const refused = await rename('coach', 'Strength Club');
      between.mockRestore();
      expect(ws.name).toBe('Archived community');
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('community.workspace.archived');
    });

    it.each<[string, unknown]>([
      ['1 character', 'A'],
      ['1 character between spaces', '  A   '],
      ['61 characters', 'x'.repeat(61)],
      ['nothing', ''],
      ['spaces only', '     '],
      ['a line break', 'Strength\nClub'],
      ['a Windows line break', 'Strength\r\nClub'],
      ['a Unicode line break', 'Strength\u2028Club'],
      ['a null character', 'Strength\u0000Club'],
      ['half a picture character at the end', 'Strength Club \ud83d'],
      ['half a picture character inside', 'Strength \udcaa Club'],
      ['characters nobody can see', '\u200b\u200b'],
      ['characters nobody can see and a space', '\u00ad \u2060\u200d'],
      ['no text', null],
      ['a number', 12],
      ['a list', ['Strength Club']],
      ['no name at all', undefined],
    ])('%s is refused with 400 and one sentence', async (_what, name) => {
      const refused = await changesNothing(() => rename('coach', name));
      expect(refused.status).toBe(400);
      expect(refused.body.message).toEqual([LENGTH]);
    });

    it.each<[string, string, string]>([
      ['2 characters', 'PT', 'PT'],
      ['60 characters', 'x'.repeat(60), 'x'.repeat(60)],
      ['60 characters and spaces around them', `  ${'x'.repeat(60)} `, 'x'.repeat(60)],
      ['60 pictures, one character each', '\u{1F4AA}'.repeat(60), '\u{1F4AA}'.repeat(60)],
      ['a character without a width inside a word', 'Stre\u200bngth Club', 'Strength Club'],
      ['wide spaces', " Sam's \t  Strength\u00a0 Club ", "Sam's Strength Club"],
      ['a flag alone', '\u{1F1FA}\u{1F1F8}', '\u{1F1FA}\u{1F1F8}'],
      ['a family in one picture', 'Fit \u{1F468}\u200d\u{1F467}', 'Fit \u{1F468}\u200d\u{1F467}'],
      ['Hindi, with marks', '\u0936\u0915\u094d\u0924\u093f', '\u0936\u0915\u094d\u0924\u093f'],
    ])('%s is taken: trimmed, inner spaces made one', async (_what, sent, stored) => {
      expect(await rename('coach', sent)).toMatchObject({ status: 200, body: { name: stored } });
      expect(ws.name).toBe(stored);
    });

    it('a word on the list is refused with the sentence of the other community texts', async () => {
      const refused = await changesNothing(() => rename('coach', `The ${REFUSED_TERM} club`));
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject(CONTENT_REJECTED);
    });

    it('a text the crisis check marks gives crisis_flag on the answer of the coach alone, saved or refused', async () => {
      const alertOfText = jest.spyOn(CommunitySafetyService.prototype, 'alertOfText');
      const saved = await rename('coach', SELF_HARM);
      expect(saved).toEqual({
        status: 200,
        body: { ...(await read('coach')).body, crisis_flag: true },
      });
      expect(saved.body.name).toBe(SELF_HARM);
      expect((await read('client')).body).not.toHaveProperty('crisis_flag');
      // Who is told of it is the safety service's own rule, as for every community text.
      expect(alertOfText.mock.calls).toEqual([
        [{ posterId: people.coach.id, place: [ws.id, null], flag: true, alert: true }],
      ]);
      alertOfText.mockRestore();

      const refused = await changesNothing(() => rename('coach', REFUSED_MATCH));
      expect(refused).toMatchObject({
        status: 422,
        body: { ...CONTENT_REJECTED, crisis_flag: true },
      });
    });

    it.each<[string, unknown]>([
      ['dm_enabled_default', false],
      ['slug', 'mine'],
      ['coach_id', 'somebody'],
      ['description', 'About us'],
      ['archived_at', null],
    ])('a body that also names %s is refused whole', async (key, value) => {
      for (const body of [{ name: 'Strength Club', [key]: value }, { [key]: value }]) {
        const refused = await changesNothing(() => call('coach', 'PATCH', body));
        expect(refused.status).toBe(400);
        expect(refused.body.message).toContain(`property ${key} should not exist`);
      }
    });

    it('stands behind the community switch: off, it answers 503 and writes nothing', async () => {
      process.env.FEATURE_COMMUNITY_API = 'false';
      expect((await changesNothing(() => rename('coach', 'Strength Club'))).status).toBe(503);
    });

    it('is a PATCH of its own path, held to the limit of the other coach writes', () => {
      const handler = Reflect.get(CommunityController.prototype, 'renameWorkspace') as object;
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.PATCH);
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('workspaces/:workspaceId');
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(
        THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN,
      );
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    });
  });

  describe('GET /community/workspaces/:workspaceId', () => {
    it('keeps every key it had and adds named, coach and, for the coach alone, suggested_name', async () => {
      const before = {
        feature_flag_state: 'enabled',
        id: ws.id,
        name: 'Community',
        owner_coach_user_id: people.coach.id,
        dm_enabled_default: true,
        created_at: (ws.created_at as Date).toISOString(),
      };
      const coach = { id: people.coach.id, first_name: 'Sam', photo_url: PHOTO };
      expect(await read('coach')).toEqual({
        status: 200,
        body: {
          ...before,
          access: 'owner',
          named: false,
          coach,
          suggested_name: "Sam's Strength Club",
        },
      });
      for (const who of ['client', 'team', 'platform'] as const) {
        expect(await read(who)).toEqual({
          status: 200,
          body: { ...before, access: 'member', named: false, coach },
        });
      }
    });

    it('a coach without a photo has photo_url null', async () => {
      delete links[String(people.coach.id)];
      expect((await read('client')).body.coach).toEqual({
        id: people.coach.id,
        first_name: 'Sam',
        photo_url: null,
      });
    });

    it.each<[string, string | null]>([
      ['no saved name', null],
      ['an empty name', ''],
      ['a blank name', '   '],
      ['an address as the name', 'sam@example.test'],
      ['an address inside the name', 'Sam sam@example.test'],
    ])(
      'a coach with %s has first_name null, never an address and never Member',
      async (_w, name) => {
        people.coach.name = name;
        for (const who of ['client', 'coach'] as const) {
          expect((await read(who)).body.coach).toEqual({
            id: people.coach.id,
            first_name: null,
            photo_url: PHOTO,
          });
        }
      },
    );

    it.each<[string, unknown, string | null]>([
      [
        'spaces around and inside',
        { business_name: "  Sam's   Strength Club " },
        "Sam's Strength Club",
      ],
      ['none set', { business_name: null }, null],
      ['no coach profile', null, null],
      ['blank', { business_name: '   ' }, null],
      ['1 character', { business_name: 'S' }, null],
      ['61 characters', { business_name: 'x'.repeat(61) }, null],
      ['a line break', { business_name: 'Strength\nClub' }, null],
      ['characters nobody can see', { business_name: '\u200b\u200b' }, null],
      ['a word on the list', { business_name: `The ${REFUSED_TERM} club` }, null],
    ])('suggested_name, business name with %s', async (_what, profile, offered) => {
      people.coach.coach_profile = profile;
      const { body } = await read('coach');
      expect(body.suggested_name).toBe(offered);
      // What is offered can be saved as it stands, and nothing is renamed by itself.
      expect(ws.name).toBe('Community');
      if (offered) expect((await rename('coach', offered)).body.name).toBe(offered);
    });

    it.each<[string, Who, Who]>([
      ['the client blocked the coach', 'client', 'coach'],
      ['the coach blocked the client', 'coach', 'client'],
    ])('%s: the client reads no coach there, everybody else does', async (_what, by, of) => {
      db.seed('userBlock', { blocker_id: people[by].id, blocked_id: people[of].id });
      expect(await read('client')).toMatchObject({
        status: 200,
        body: { name: 'Community', coach: null },
      });
      expect((await read('team')).body.coach).toMatchObject({ first_name: 'Sam' });
      expect((await read('coach')).body.coach).toMatchObject({ first_name: 'Sam' });
      db.table('userBlock').length = 0;
      expect((await read('client')).body.coach).toMatchObject({ first_name: 'Sam' });
    });

    it('a person outside is still answered 403, an unknown id 404', async () => {
      for (const who of ['otherClient', 'otherCoach'] as const) {
        const refused = await read(who);
        expect(refused.status).toBe(403);
        expect(refused.body).toMatchObject({
          error: 'forbidden',
          code: 'community.workspace.no_access',
        });
        expect(JSON.stringify(refused.body)).not.toMatch(/Sam|Community/);
      }
      expect(await read('coach', randomUUID())).toMatchObject({
        status: 404,
        body: { error: 'not_found', code: 'community.workspace.not_found' },
      });
    });
  });
});
