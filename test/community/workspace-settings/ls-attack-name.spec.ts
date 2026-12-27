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

describe('LS attack', () => {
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

  const raw = async (who: Who, body: string | undefined, type?: string) => {
    const res = await fetch(`${base}/api/community/workspaces/${String(ws.id)}`, {
      method: 'PATCH',
      headers: { ...(type ? { 'content-type': type } : {}), 'x-test-user': String(people[who].id) },
      body,
    });
    const text = await res.text();
    return { status: res.status, text };
  };

  it.each<[string, string | undefined, string | undefined]>([
    ['no body', undefined, undefined],
    ['empty object', '{}', 'application/json'],
    ['a list around it', '[{"name":"Taken"}]', 'application/json'],
    ['an empty list', '[]', 'application/json'],
    ['null', 'null', 'application/json'],
    ['broken json', '{"name":', 'application/json'],
    ['plain text', 'name=Taken', 'text/plain'],
    ['name as object', '{"name":{"toString":"x","length":5}}', 'application/json'],
    ['name true', '{"name":true}', 'application/json'],
    [
      '__proto__ beside',
      '{"name":"Taken","__proto__":{"dm_enabled_default":false}}',
      'application/json',
    ],
    ['constructor beside', '{"name":"Taken","constructor":{"x":1}}', 'application/json'],
    ['100 KB of spaces', JSON.stringify({ name: `a${' '.repeat(90_000)}b` }), 'application/json'],
    ['90 KB of text', JSON.stringify({ name: 'x'.repeat(90_000) }), 'application/json'],
    ['200 KB', JSON.stringify({ name: 'x'.repeat(200_000) }), 'application/json'],
    ['form', 'name=Formed', 'application/x-www-form-urlencoded'],
  ])('SHAPE %s', async (what, body, type) => {
    const before = structuredClone(ws);
    const t0 = Date.now();
    const r = await raw('coach', body, type);
    console.log(
      `SHAPE ${what}: ${r.status} ${r.text.slice(0, 160)} name=${JSON.stringify(ws.name).slice(0, 40)} dm=${String(ws.dm_enabled_default)} ${Date.now() - t0}ms`,
    );
    expect(r.status).toBeLessThan(500);
    expect({ ...ws, name: 0, updated_at: 0 }).toEqual({ ...before, name: 0, updated_at: 0 });
  });

  const NAMES: Array<[string, string]> = [
    ['two zero width spaces', '\u200b\u200b'],
    ['two word joiners', '\u2060\u2060'],
    ['two hangul fillers', '\u3164\u3164'],
    ['two braille blanks', '\u2800\u2800'],
    ['two soft hyphens', '\u00ad\u00ad'],
    ['zero width spaces round a letter', '\u200bA\u200b'],
    ['right to left override', '\u202Ebulc ymmaS'],
    ['open isolate', '\u2067Club'],
    ['one picture', '\u{1F4AA}'],
    ['one flag', '\u{1F1FA}\u{1F1F8}'],
    ['a family', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'],
    ['ten families', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'.repeat(10)],
    ['lone surrogate', 'Club \ud83d'],
    ['half words e acute NFD', 'Cafe\u0301 Club'],
    ['line separator at the end', 'Strength Club\u2028'],
    ['line break at the end', 'Strength Club\n'],
    ['tab inside', 'Strength\tClub'],
    ['next line U+0085', 'Strength\u0085Club'],
    ['vertical tab', 'Strength\u000bClub'],
    ['ideographic space', 'Strength\u3000Club'],
    ['community small', 'community'],
    ['Community', 'Community'],
    ['Community with zero width', 'Community\u200b'],
    ['Van Dyke Strength', 'Van Dyke Strength'],
    [
      'a word with a zero width space inside',
      `The ${REFUSED_TERM.slice(0, 2)}\u200b${REFUSED_TERM.slice(2)} club`,
    ],
    ['markup', '<b>Club</b> & "Co"'],
    ['an address', 'sam@example.com'],
    ['Zalgo', `C${'\u0301'.repeat(59)}`],
  ];
  it.each(NAMES)('NAME %s', async (what, name) => {
    const r = await rename('coach', name);
    console.log(
      `NAME ${what}: ${r.status} stored=${JSON.stringify(ws.name)} named=${String(r.body.named)}`,
    );
    expect(r.status).toBeLessThan(500);
    people.coach.coach_profile = { business_name: name };
    const home = await read('coach');
    // what is offered can be saved, and the other way round
    expect(home.body.suggested_name === null).toBe(r.status !== 200);
  });

  it('RIGHTS a coach whose role was taken away (role student, community still theirs)', async () => {
    people.coach.role = 'student';
    const r = await rename('coach', 'Still mine');
    console.log(`RIGHTS demoted coach: ${r.status} name=${String(ws.name)}`);
    expect(r.status).toBe(403);
  });

  it('RIGHTS a stranger learns nothing of the word list, the archive or the body', async () => {
    for (const who of ['otherClient', 'otherCoach', 'client', 'team', 'platform'] as const) {
      const word = await changesNothing(() => rename(who, `The ${REFUSED_TERM} club`));
      expect([word.status, word.body.code]).toEqual([403, 'community.workspace.not_coach']);
      ws.archived_at = new Date();
      const arch = await changesNothing(() => rename(who, 'Taken over'));
      expect([arch.status, arch.body.code]).toEqual([403, 'community.workspace.not_coach']);
      ws.archived_at = null;
      expect(JSON.stringify(arch.body)).not.toMatch(/Sam|Strength/);
    }
  });

  it('ADDRESS a saved name that is an address is not read by a client as first_name', async () => {
    people.coach.name = 'sam.rivera@example.test';
    const r = await read('client');
    console.log(`ADDRESS first_name=${JSON.stringify((r.body.coach as Row).first_name)}`);
    expect(JSON.stringify(r.body.coach)).not.toContain('@');
  });

  it('BLOCK a client in a block: the answer holds no name or photo of the coach', async () => {
    db.seed('userBlock', { blocker_id: people.coach.id, blocked_id: people.client.id });
    const r = await read('client');
    expect(r.body.coach).toBeNull();
    expect(JSON.stringify(r.body)).not.toMatch(/Sam|sam\.jpg/);
    console.log(`BLOCK body ${JSON.stringify(r.body)}`);
  });

  it('GONE a coach row that is missing answers without a coach, not 500', async () => {
    db.table('user').splice(db.table('user').indexOf(people.coach), 1);
    const r = await read('client');
    console.log(`GONE ${r.status} ${JSON.stringify(r.body)}`);
    expect(r.status).toBe(200);
    expect(r.body.coach).toBeNull();
  });
});
