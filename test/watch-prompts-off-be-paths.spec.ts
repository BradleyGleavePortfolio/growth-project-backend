/**
 * WATCH-PROMPTS-OFF-BE (#CABO-E35): what a coach's app gets with the value the production switch list
 * (.github/fly-env-desired-state.json) declares for the coach prompts from wearable data, never a
 * hard-coded "off". Real HTTP, controllers, guards and error envelope; the sign-in check is replaced
 * and the two services only record that they were reached.
 *
 *   WO1 no prompt is made, listed, dismissed or acted on: each route answers as any other community
 *       feature that is switched off, for a coach and the owner, before the service is reached.
 *   WO2 the flag the installed apps read is false for every role, so no coach sees the entry; the
 *       other community flags do not move.
 *   WO3 with the switch "true" each route reaches the service and a coach reads true (so WO1 and WO2
 *       pin something real).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Response } from 'express';
import type { AuthedRequest } from '../src/auth/auth-request';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { CommunityAccessService } from '../src/community/community-access.service';
import { CommunitySearchController } from '../src/community/search/community-search.controller';
import { CommunitySearchService } from '../src/community/search/community-search.service';
import { SearchIndexerService } from '../src/community/search/search-indexer.service';
import { CommunityWearablePromptsController } from '../src/community/wearable-prompts/wearable-prompts.controller';
import { WearablePromptsService } from '../src/community/wearable-prompts/wearable-prompts.service';
import { FeatureFlagsController } from '../src/feature-flags/feature-flags.controller';
import { FeatureFlagsService } from '../src/feature-flags/feature-flags.service';
import { FeatureFlagsTelemetry } from '../src/feature-flags/feature-flags.telemetry';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { PrismaService } from '../src/prisma.service';

const PROMPTS = 'FEATURE_COMMUNITY_WEARABLE_PROMPTS';
const SEARCH = 'FEATURE_COMMUNITY_SEARCH';
const COMMUNITY = [
  'FEATURE_COMMUNITY_API',
  SEARCH,
  PROMPTS,
  'FEATURE_COMMUNITY_CLASSROOM_POSTS',
  'FEATURE_COMMUNITY_EVENTS',
];
const declared: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, '..', '.github', 'fly-env-desired-state.json'), 'utf8'),
).flags;
const TOUCHED = [...COMMUNITY, 'FEATURE_COMMUNITY_API_ALLOWLIST'];
const saved = TOUCHED.map((n) => [n, process.env[n]] as const);
const setEnv = (name: string, value: string | undefined): void => {
  if (value === undefined || value === 'unset') delete process.env[name];
  else process.env[name] = value;
};

const SPACE = randomUUID();
const PROMPT = randomUUID();
const CLIENT = randomUUID();
const BASE = `/community/workspaces/${SPACE}/wearable-prompts`;
/** Every route of the prompts, with the service call behind it. */
const ROUTES: Array<[string, string, string]> = [
  ['POST', `${BASE}/generate`, 'generate'],
  ['GET', BASE, 'list'],
  ['POST', `${BASE}/${PROMPT}/dismiss`, 'dismiss'],
  ['POST', `${BASE}/${PROMPT}/act-on`, 'actOn'],
];

describe('WATCH-PROMPTS-OFF-BE: the coach prompts with the declared value', () => {
  const prompts: Record<string, jest.Mock> = Object.fromEntries(
    ROUTES.map(([, , fn]) => [fn, jest.fn(async () => ({ reached: fn }))]),
  );
  let app: INestApplication;
  let url: string;

  const call = async (role: string, method: string, path: string) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { 'x-test-role': role, 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ clientId: CLIENT }) : undefined,
    });
    const { timestamp: _t, path: _p, ...body } = await res.json();
    return { status: res.status, body };
  };
  const reached = () => ROUTES.filter(([, , fn]) => prompts[fn].mock.calls.length > 0).length;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        CommunityWearablePromptsController,
        CommunitySearchController,
        FeatureFlagsController,
      ],
      providers: [
        FeatureFlagsService,
        { provide: FeatureFlagsTelemetry, useValue: { evaluated: jest.fn() } },
        { provide: WearablePromptsService, useValue: prompts },
        ...[
          CommunitySearchService,
          SearchIndexerService,
          CommunityAccessService,
          PrismaService,
        ].map((provide) => ({ provide, useValue: {} })),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
      Object.assign(req, { user: { id: randomUUID(), role: req.headers['x-test-role'] } });
      next();
    });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
    for (const n of COMMUNITY) setEnv(n, declared[n]);
  });
  afterAll(async () => {
    await app?.close();
    for (const [n, v] of saved) setEnv(n, v);
  });

  it('WO1 every route answers as another switched off community feature, for a coach and the owner; the service is never reached', async () => {
    setEnv(SEARCH, 'unset');
    const off = await call('coach', 'GET', `/community/workspaces/${SPACE}/search?q=run`);
    expect([off.status, off.body.error]).toEqual([503, 'community.disabled']);
    for (const role of ['coach', 'owner'])
      for (const [method, path] of ROUTES)
        expect([role, method, path, await call(role, method, path)]).toEqual([
          role,
          method,
          path,
          off,
        ]);
    expect(reached()).toBe(0);
  });

  it('WO2 the flag of the app reads false for a coach, the owner and a client; the other community flags stay on', async () => {
    for (const role of ['coach', 'owner', 'student']) {
      const { status, body } = await call(role, 'GET', '/me/feature-flags');
      const { coach_community_wearable_prompts, community_search, community_events } = body.flags;
      expect([role, status, coach_community_wearable_prompts]).toEqual([role, 200, false]);
      expect([role, community_search, community_events]).toEqual([role, true, true]);
    }
  });

  it('WO3 control: with "true" every route reaches the service and a coach reads true', async () => {
    setEnv(PROMPTS, 'true');
    for (const [method, path, fn] of ROUTES)
      expect((await call('coach', method, path)).body).toEqual({ reached: fn });
    expect(reached()).toBe(ROUTES.length);
    const { body } = await call('coach', 'GET', '/me/feature-flags');
    expect(body.flags.coach_community_wearable_prompts).toBe(true);
  });
});
