/**
 * The wearable prompts of a coach on a real Postgres with every migration in it: list, dismiss and
 * act-on ask for the present coach, as generate does. Real HTTP, controller, flags and services;
 * only the check of the sign-in token is replaced.
 *
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type ExecutionContext, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient, type Role } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityWearablePromptsController } from '../../src/community/wearable-prompts/wearable-prompts.controller';
import { WearablePromptsRepository } from '../../src/community/wearable-prompts/wearable-prompts.repository';
import { WearablePromptsService } from '../../src/community/wearable-prompts/wearable-prompts.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { WearableInsightsService } from '../../src/wearables/insights/wearable-insights.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'wearable-prompts-present-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

const FLAGS = ['FEATURE_COMMUNITY_API', 'FEATURE_COMMUNITY_WEARABLE_PROMPTS'] as const;
const DAY = new Date('2026-12-20T06:00:00.000Z').getTime();

(DB_URL ? describe : describe.skip)('wearable prompts: the present coach', () => {
  const prisma = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const db = cast<PrismaService>(prisma);
  const [kim, lee, sam, owner] = Array.from({ length: 4 }, () => randomUUID());
  const roles: Record<string, Role> = {
    [kim]: 'coach',
    [lee]: 'coach',
    [sam]: 'coach',
    [owner]: 'owner',
  };
  const space: Record<string, string> = {};
  const before = FLAGS.map((f) => process.env[f]);
  let app: INestApplication;
  let url: string;
  let reads = 0;
  let made = 0;

  const person = async (role: Role, coach_id: string | null, id: string = randomUUID()) => {
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `prompt-present-${id}`,
        name: 'Test user',
        role,
        coach_id,
      },
    });
    return id;
  };
  /** One open prompt; a later one is newer. */
  const promptOf = async (coachId: string, clientId: string) => {
    const row = await prisma.communityWearablePrompt.create({
      data: {
        ...{ coachId, clientId, workspaceId: space[coachId], metricKey: 'HRV_MS' },
        ...{ promptText: 'A prompt.', generatedAt: new Date(DAY + ++made * 1000) },
      },
    });
    return row.id;
  };
  const clientOf = async (coach: string) => {
    const client = await person('student', coach);
    return { client, prompt: await promptOf(coach, client) };
  };
  const change = (id: string, data: { coach_id?: string | null; deleted_at?: Date }) =>
    prisma.user.update({ where: { id }, data });
  const call = async (method: string, who: string, path: string) => {
    const res = await fetch(`${url}/community/workspaces/${space[who]}/wearable-prompts${path}`, {
      method,
      headers: { 'x-test-user': who },
    });
    return { status: res.status, body: await res.json() };
  };
  const list = async (who: string, query = '') => {
    const { status, body } = await call('GET', who, query);
    return status === 200 ? body.prompts.map((p: { id: string }) => p.id) : status;
  };

  /** In no list; dismiss and act-on answer as for an unknown id and write nothing. */
  const expectAsUnknown = async (coach: string, client: string, prompt: string) => {
    for (const query of ['', '?includeDismissed=true', `?clientId=${client}`]) {
      expect(await list(coach, query)).toEqual([]);
    }
    for (const act of ['dismiss', 'act-on']) {
      const [answer, unknown] = await Promise.all(
        [prompt, randomUUID()].map(async (id) => {
          const { status, body } = await call('POST', coach, `/${id}/${act}`);
          return [status, body.error, body.code, body.message];
        }),
      );
      expect(answer).toEqual(unknown);
      expect(answer[0]).toBe(404);
    }
    const row = await prisma.communityWearablePrompt.findUniqueOrThrow({ where: { id: prompt } });
    expect(row).toMatchObject({ dismissedAt: null, actedOnAt: null });
  };

  beforeAll(async () => {
    for (const f of FLAGS) process.env[f] = 'true';
    for (const id of [kim, lee, sam, owner]) {
      await person(roles[id], null, id);
      space[id] = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_workspaces"
          ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${space[id]}::uuid, ${id}, 'Test workspace', ${`present-${space[id]}`}, now())`;
    }
    const service = new WearablePromptsService(
      new WearablePromptsRepository(db),
      new CommunityAccessService(db),
      ...cast<[never, never, never]>([{}, {}, {}]),
      new WearableInsightsService(db, cast({}), cast({}), cast({})),
      cast({ capture: jest.fn() }),
      db,
    );
    const module = await Test.createTestingModule({
      controllers: [CommunityWearablePromptsController],
      providers: [{ provide: WearablePromptsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          req.user = { id: req.headers['x-test-user'], role: roles[req.headers['x-test-user']] };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    prisma.$on('query', (e) => void (reads += /^SELECT/i.test(e.query) ? 1 : 0));
  });
  beforeEach(async () => {
    await prisma.communityWearablePrompt.deleteMany({
      where: { coachId: { in: [kim, lee, sam, owner] } },
    });
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    FLAGS.forEach((f, i) => {
      if (before[i] === undefined) delete process.env[f];
      else process.env[f] = before[i];
    });
  });

  it('a present client: listed, acted on and dismissed as before', async () => {
    const { client, prompt } = await clientOf(kim);
    expect(await list(kim)).toEqual([prompt]);
    expect(await list(kim, `?clientId=${client}`)).toEqual([prompt]);
    for (const [act, stamp] of [
      ['act-on', 'actedOnAt'],
      ['dismiss', 'dismissedAt'],
    ]) {
      const first = await call('POST', kim, `/${prompt}/${act}`);
      expect([first.status, first.body.id]).toEqual([200, prompt]);
      expect(first.body[stamp]).not.toBeNull();
      expect((await call('POST', kim, `/${prompt}/${act}`)).body).toEqual(first.body);
    }
    expect(await list(kim)).toEqual([]);
    expect(await list(kim, '?includeDismissed=true')).toEqual([prompt]);
  });

  it('a client with another coach now', async () => {
    const { client, prompt } = await clientOf(kim);
    await change(client, { coach_id: lee });
    await expectAsUnknown(kim, client, prompt);
    const own = await promptOf(lee, client);
    expect(await list(lee)).toEqual([own]);
  });

  it('a client without a coach now', async () => {
    const { client, prompt } = await clientOf(kim);
    await change(client, { coach_id: null });
    await expectAsUnknown(kim, client, prompt);
    await change(client, { coach_id: kim });
    expect(await list(kim)).toEqual([prompt]);
  });

  it('a client whose account is closed', async () => {
    const { client, prompt } = await clientOf(kim);
    await change(client, { deleted_at: new Date(DAY) });
    await expectAsUnknown(kim, client, prompt);
  });

  it('a second coach of a team: asked as in generate, the client has to be their own', async () => {
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: kim, sub_coach_id: sam } });
    const { client, prompt } = await clientOf(kim);
    await prisma.subCoachAssignment.create({
      data: { head_coach_id: kim, sub_coach_id: sam, client_id: client },
    });
    await expectAsUnknown(sam, client, await promptOf(sam, client));
    expect(await list(kim)).toEqual([prompt]);
    const own = await clientOf(sam);
    expect(await list(sam)).toEqual([own.prompt]);
  });

  it('the owner account keeps its own prompts, as in generate', async () => {
    const prompt = await promptOf(owner, await person('student', kim));
    expect(await list(owner)).toEqual([prompt]);
    expect((await call('POST', owner, `/${prompt}/dismiss`)).status).toBe(200);
  });

  it('the limit counts what is shown, and the reads do not grow with the list', async () => {
    const one = await clientOf(kim);
    reads = 0;
    expect(await list(kim)).toEqual([one.prompt]);
    const forOne = reads;
    const two = await clientOf(kim);
    const moved = await clientOf(kim);
    await change(moved.client, { coach_id: lee });
    expect(await list(kim, '?limit=1')).toEqual([two.prompt]);
    for (let i = 0; i < 6; i++) await clientOf(kim);
    reads = 0;
    expect(await list(kim)).toHaveLength(8);
    expect(reads).toBe(forOne);
  });
});
