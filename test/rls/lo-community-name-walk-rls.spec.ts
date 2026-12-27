// Review walk (seat LO, never merge): the coach names the community, over HTTP, on the replayed migration chain, with
// the real controller, roles guard, switch guard, body check, error filter, services and Prisma client.
import 'reflect-metadata';
import type { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient, type User } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { CommunityController } from '../../src/community/community.controller';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { REFUSED_TERM } from '../community/safety/crisis-text-world';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');

type Who = 'coach' | 'client' | 'second' | 'pkg' | 'other' | 'otherClient' | 'assistant' | 'platform' | 'gone' | 'goneClient';
const ORDER: Who[] = ['coach', 'other', 'assistant', 'platform', 'gone', 'client', 'second', 'pkg', 'otherClient', 'goneClient'];
const COACH_OF: Partial<Record<Who, Who>> = { client: 'coach', second: 'coach', pkg: 'coach', otherClient: 'other', goneClient: 'gone' };
const NAME: Record<Who, string> = {
  coach: 'Sam Rivera', other: 'Lee Park', assistant: 'Kim Moss', platform: 'Pat Hill', gone: 'Max Stone',
  client: 'Ana Diaz', second: 'Bo Lind', pkg: 'Cy Vance', otherClient: 'Jo Reed', goneClient: 'Di Poe',
};
const roleOf = (w: Who) => (COACH_OF[w] ? 'student' : w === 'platform' ? 'owner' : 'coach');

(DB_URL ? describe : describe.skip)('LO walk: a coach names the community', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const community = new CommunityService(db, new CommunityRepository(db), new CommunitySafetyService(db));
  const id = Object.fromEntries(ORDER.map((k) => [k, randomUUID()])) as Record<Who, string>;
  let app: INestApplication;
  let base: string;
  let ws = '';
  const call = async (who: Who, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api/community/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-user': id[who] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const read = (who: Who, w = ws) => call(who, 'GET', `workspaces/${w}`);
  const rename = (who: Who, name: unknown, w = ws) => call(who, 'PATCH', `workspaces/${w}`, { name });
  const row = (w = ws) => prisma.communityWorkspace.findUniqueOrThrow({ where: { id: w } });
  const said: string[] = [];
  const say = (k: string, v: unknown) => said.push(`${k}: ${JSON.stringify(v)}`);

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    for (const k of ORDER) {
      const c = COACH_OF[k];
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`lo-name-${id[k]}`}, ${NAME[k]}, ${roleOf(k)}::"Role", ${c ? id[c] : null})`;
    }
    await prisma.coachProfile.create({
      data: { user_id: id.coach, business_name: '  Iron  & Oak ', invite_code: `GP-${randomUUID()}` },
    });
    const signedIn: CanActivate = {
      async canActivate(ctx: ExecutionContext) {
        const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; user?: User }>();
        req.user = (await prisma.user.findUnique({ where: { id: req.headers['x-test-user'] } })) ?? undefined;
        if (!req.user) throw new UnauthorizedException();
        return true;
      },
    };
    const ref = await Test.createTestingModule({
      controllers: [CommunityController],
      providers: [
        { provide: CommunityService, useValue: community },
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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    process.stderr.write(`\nLO-SAID\n${said.join('\n')}\nLO-END\n`);
  });

  it('W1 first open, the offer, the name, the client, the change; nothing else moves', async () => {
    const opened = await call('coach', 'GET', 'me');
    ws = opened.body.workspace_id;
    expect(ws).toBeTruthy();
    const first = await read('coach');
    expect(first.body).toMatchObject({ name: 'Community', named: false, suggested_name: 'Iron & Oak', access: 'owner' });
    const meBefore = await call('client', 'GET', 'me'); // first touch makes the client's row
    expect(meBefore.body.workspace_id).toBe(ws);
    const spacesBefore = await call('client', 'GET', 'cohorts');
    expect((await read('client')).body).toMatchObject({ name: 'Community', named: false, access: 'member', coach: { id: id.coach, first_name: 'Sam', photo_url: null } });
    const before = await row();

    const saved = await rename('coach', first.body.suggested_name);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ ...first.body, name: 'Iron & Oak', named: true });
    const seen = await read('client');
    expect(seen.body).toMatchObject({ name: 'Iron & Oak', named: true });
    expect(Object.keys(seen.body)).not.toContain('suggested_name');

    expect((await rename('coach', "  Sam's \t Strength   Club\n")).body.name).toBe("Sam's Strength Club");
    expect((await read('client')).body.name).toBe("Sam's Strength Club");
    expect((await read('second')).body.name).toBe("Sam's Strength Club");
    const after = await row();
    expect(after).toEqual({ ...before, name: "Sam's Strength Club", updated_at: after.updated_at });
    const meAfter = await call('client', 'GET', 'me');
    expect(meAfter.body).toEqual(meBefore.body);
    expect((await call('client', 'GET', 'cohorts')).body).toEqual(spacesBefore.body);
    expect((await call('coach', 'GET', 'me')).body.workspace_id).toBe(ws);
    expect(await row()).toEqual(after);
  });

  it('W2 everybody else is refused and nothing moves', async () => {
    const space = await prisma.communityCohort.findFirstOrThrow({ where: { workspace_id: ws, name: 'Everyone' } });
    await prisma.communityMembership.create({ data: { workspace_id: ws, cohort_id: space.id, user_id: id.assistant, role: 'assistant', status: 'active' } });
    const before = await row();
    for (const w of ['client', 'second', 'other', 'otherClient', 'assistant', 'platform'] as const) {
      const r = await rename(w, 'Taken');
      expect([w, r.status, r.body.code]).toEqual([w, 403, 'community.workspace.not_coach']);
    }
    expect(await row()).toEqual(before);
    say('GET as', Object.fromEntries(await Promise.all((['assistant', 'platform', 'other', 'otherClient'] as const).map(async (w) => [w, [(await read(w)).status, Object.keys((await read(w)).body)]]))));
  });

  it('W3 two names at once: one of the two stays, both answers are 200', async () => {
    const seen: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const [a, b] = await Promise.all([rename('coach', `Left ${i}`), rename('coach', `Right ${i}`)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const now = (await row()).name;
      expect([`Left ${i}`, `Right ${i}`]).toContain(now);
      seen.push(`${a.body.name}|${b.body.name}|${now}`);
    }
    say('two at once', seen);
    expect(await prisma.communityWorkspace.count({ where: { coach_id: id.coach } })).toBe(1);
  });

  it('W4 what can be typed', async () => {
    const tries: Array<[string, unknown]> = [
      ['two zero width spaces', '\u200b\u200b'], ['two joiners', '\u200d\u200d'], ['two soft hyphens', '\u00ad\u00ad'],
      ['two BOM', '\ufeff\ufeff'], ['hangul filler', '\u3164\u3164'], ['right to left override', '\u202eClub Strength'],
      ['RTL Hebrew', '\u05de\u05d5\u05e2\u05d3\u05d5\u05df \u05db\u05d5\u05d7'], ['family picture x9', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}'.repeat(9)],
      ['flag x30', '\u{1F1FA}\u{1F1F8}'.repeat(30)], ['flag x31', '\u{1F1FA}\u{1F1F8}'.repeat(31)], ['one flag', '\u{1F1FA}\u{1F1F8}'], ['one picture', '\u{1F4AA}'],
      ['Community', 'Community'], ['community', 'community'], ['  Community ', '  Community '], ['vertical tab', 'A\vB'], ['form feed', 'A\fB'], ['NEL', 'A\u0085B'],
      ['ideographic space', '\u5f37\u3000\u3000\u3044'], ['half a picture at the end', `${'x'.repeat(58)}\ud83d`], ['html', '<b>Club</b>'], ['quotes', "O'Neil \"Fit\" & Co"],
      ['100000 characters', 'x'.repeat(100000)], ['80000 spaces inside', `A${' '.repeat(80000)}B`], ['an object', { set: 'Club' }], ['true', true], ['a list of one', ['Club']],
    ];
    for (const [what, name] of tries) {
      const t0 = Date.now();
      const r = await rename('coach', name);
      const back = r.status === 200 ? (await read('client')).body : null;
      say(what, [r.status, r.status === 200 ? r.body.name : r.body.message, back && back.name === r.body.name, back?.named, Date.now() - t0 > 500 ? `${Date.now() - t0}ms` : '']);
    }
  });

  it('W4b half a picture, in the other names and texts of a community', async () => {
    const access = new CommunityAccessService(db);
    const writes = new CommunityCohortWriteService(access, new CommunityCohortWriteRepository(db));
    const coach = await prisma.user.findUniqueOrThrow({ where: { id: id.coach } });
    const how = (p: Promise<unknown>) => p.then(() => 'saved', (e: { status?: number; name?: string }) => e.status ?? e.name ?? 'failed');
    say('space name with half a picture', await how(writes.create(coach, ws, { name: 'Cut \ud83d' } as never)));
    say('space name with a refused word', await how(writes.create(coach, ws, { name: `The ${REFUSED_TERM} room` } as never)));
    say('community name with the same word', (await rename('coach', `The ${REFUSED_TERM} room`)).status);
  });

  it('W5 a block either way, then none', async () => {
    await rename('coach', 'Iron & Oak');
    for (const [by, of] of [['client', 'coach'], ['coach', 'client']] as const) {
      const b = await prisma.userBlock.create({ data: { blocker_id: id[by], blocked_id: id[of] } });
      const mine = (await read('client')).body;
      expect([mine.name, mine.named, mine.coach]).toEqual(['Iron & Oak', true, null]);
      expect(JSON.stringify(mine)).not.toMatch(/Sam/);
      expect((await read('second')).body.coach.first_name).toBe('Sam');
      expect((await read('coach')).body.coach.first_name).toBe('Sam');
      await prisma.userBlock.delete({ where: { id: b.id } });
    }
    expect((await read('client')).body.coach.first_name).toBe('Sam');
  });

  it('W6 who still reads it: left a space, moved away, banned; and an address as a saved name', async () => {
    const space = await prisma.communityCohort.findFirstOrThrow({ where: { workspace_id: ws, name: 'Everyone' } });
    await prisma.communitySpaceRead.upsert({
      where: { user_id_cohort_id: { cohort_id: space.id, user_id: id.second } },
      create: { cohort_id: space.id, user_id: id.second, left_at: new Date() } as never,
      update: { left_at: new Date() },
    }).catch((e: Error) => say('left row', e.message.slice(0, 200)));
    say('left one space', (await read('second')).status);
    await prisma.user.update({ where: { id: id.second }, data: { coach_id: id.other } });
    const moved = await read('second');
    say('moved to another coach', [moved.status, moved.body.code]);
    expect(moved.status).toBe(403);
    await prisma.user.update({ where: { id: id.coach }, data: { name: 'sam@example.test' } });
    say('address as name', (await read('client')).body.coach);
    await prisma.user.update({ where: { id: id.coach }, data: { name: '  ' } });
    say('blank name', (await read('client')).body.coach);
    await prisma.user.update({ where: { id: id.coach }, data: { name: 'Sam Rivera' } });
  });

  it('W7 a coach who closed the account', async () => {
    const w = (await call('gone', 'GET', 'me')).body.workspace_id as string;
    await rename('gone', 'Stone Crew', w);
    await call('goneClient', 'GET', 'me');
    expect((await read('goneClient', w)).body.name).toBe('Stone Crew');
    const space = await prisma.communityCohort.findFirstOrThrow({ where: { workspace_id: w, name: 'Everyone' } });
    await prisma.communityMembership.create({ data: { workspace_id: w, cohort_id: space.id, user_id: id.assistant, role: 'assistant', status: 'active' } });
    // As account-deletion.service.ts and account-deletion.manifest.ts leave the rows.
    await prisma.user.updateMany({ where: { coach_id: id.gone }, data: { coach_id: null } });
    await prisma.user.update({ where: { id: id.gone }, data: { name: 'Deleted user', deleted_at: new Date(), archived_at: new Date() } });
    await prisma.communityWorkspace.update({ where: { id: w }, data: { name: 'Archived community', description: null, archived_at: new Date() } });
    const c = await read('goneClient', w);
    expect(c.status).toBe(403);
    say('assistant of a closed community', (await read('assistant', w)).body);
    const late = await rename('gone', 'Back again', w);
    expect([late.status, late.body.code]).toEqual([409, 'community.workspace.archived']);
    expect((await row(w)).name).toBe('Archived community');
  });
});
