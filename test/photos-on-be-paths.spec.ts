/**
 * PHOTOS-ON-BE: what space chat photos do with the value the PR's own manifest
 * (.github/fly-env-desired-state.json) declares, never a hard-coded "true".
 *
 *   PP-1 a member gets through the upload route's guard chain and gets one
 *        upload link for a space they can open.
 *   PP-2 a photo send gets past the switch to the storage check and the photo
 *        check; with no photo check key it is refused with 503
 *        PHOTO_CHECK_UNAVAILABLE and nothing is written (fail closed).
 *   PP-3 with the switch unset the route is 404 and a send is 422
 *        community.image.disabled before any storage read (so PP-1 and PP-2
 *        pin something real).
 *   PP-4 boot with the manifest's values: no photo warning with the key set;
 *        one warning and no refusal to boot without it.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { User } from '@prisma/client';
import type { AuthedRequest } from '../src/auth/auth-request';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { assertEnv } from '../src/common/env-validation';
import type { AiEgressService } from '../src/ai-egress/ai-egress.service';
import type { CommunityAccessService } from '../src/community/community-access.service';
import { CommunityFeatureFlagGuard } from '../src/community/community-feature-flag.guard';
import {
  type CommunityImageStore,
  mintImageKey,
} from '../src/community/images/community-image-store';
import { CommunityImagesController } from '../src/community/images/community-images.controller';
import type { CommunityMessagesRepository } from '../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../src/community/realtime/community-realtime.service';
import type { PrismaService } from '../src/prisma.service';
import { safetyWithBlocks } from './community/safety/safety-test-helpers';

function stub<T>(v: unknown): T {
  return v as T;
}

// ── the PR's own manifest ─────────────────────────────────────────────────────
const manifestFlags: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, '..', '.github', 'fly-env-desired-state.json'), 'utf8'),
).flags;
const FROM_MANIFEST = [
  'FEATURE_COMMUNITY_IMAGES',
  'FEATURE_COMMUNITY_API',
  'FEATURE_COMMUNITY_MENTIONS',
  'FEATURE_COMMUNITY_PLAN_TAGS',
] as const;
const TOUCHED = [
  ...FROM_MANIFEST,
  'FEATURE_COMMUNITY_API_ALLOWLIST',
  'PHOTO_CHECK_OPENAI_API_KEY',
  'VOICE_KEY_SIGNING_SECRET',
];
const saved: Record<string, string | undefined> = {};
for (const k of TOUCHED) saved[k] = process.env[k];

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined || value === 'unset') delete process.env[name];
  else process.env[name] = value;
}

/** process.env as production will have it after Env Sync applies this manifest (no photo check key here). */
beforeEach(() => {
  for (const k of FROM_MANIFEST) setEnv(k, manifestFlags[k]);
  delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
  delete process.env.PHOTO_CHECK_OPENAI_API_KEY;
  process.env.VOICE_KEY_SIGNING_SECRET = 'photos-on-be-test-secret';
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const k of TOUCHED) setEnv(k, saved[k]);
});

const WS = '22222222-2222-4222-8222-222222222222';
const SPACE = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-0000-4000-8000-000000000001';
const COACH = 'cccccccc-0000-4000-8000-000000000001';
const member = stub<User>({ id: MEMBER, role: 'student', coach_id: COACH });
const space = { id: SPACE, workspace_id: WS, kind: 'group' };
const dto = { mime: 'image/jpeg' as const, size_bytes: 2 * 1024 * 1024 };

/** A member who can open SPACE, a store whose reads are recorded, and the real controller and service. */
function world() {
  const access = stub<CommunityAccessService>({
    findCohort: jest.fn(async (id: string) => (id === SPACE ? space : null)),
    canAccessCohort: jest.fn(async () => true),
    assertCanPost: jest.fn(async () => undefined),
  });
  const signUpload = jest.fn(async (owner: string, cohortId: string) => ({
    upload_url: `https://storage.test/upload/${owner}/${cohortId}`,
    key: mintImageKey(owner, cohortId),
    expires_at: new Date(Date.now() + 7_200_000).toISOString(),
    sweep_at: new Date(Date.now() + 7_500_000),
  }));
  const check = jest.fn(async () => ({ result: 'ok', size: 1024 }));
  const store = stub<CommunityImageStore>({
    signUpload,
    check,
    removeObjects: jest.fn(async () => ({ failed: false })),
    publish: jest.fn(async () => undefined),
  });
  const erasures: unknown[] = [];
  const prisma = stub<PrismaService>({
    communityVoiceErasure: {
      updateMany: async () => ({ count: 0 }),
      upsert: async ({ create }: { create: unknown }) => (erasures.push(create), create),
    },
  });
  const written = jest.fn(async () => {
    throw new Error('a photo message was written');
  });
  const repo = stub<CommunityMessagesRepository>({
    findById: jest.fn(async () => null),
    createImageMessage: written,
    createKeyedImageMessage: written,
  });
  // The photo check's egress: with no key the check refuses before it is used.
  const egress = stub<AiEgressService>(
    new Proxy(
      {},
      {
        get: (_t, p) => {
          throw new Error(`egress.${String(p)} was used`);
        },
      },
    ),
  );
  const service = new CommunityMessagesService(
    access,
    repo,
    stub<CommunityRealtimeService>({}),
    stub<PlanContextService>({ validate: async (_u: User, tag: unknown) => tag }),
    safetyWithBlocks(),
    stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    store,
    undefined,
    egress,
  );
  const controller = new CommunityImagesController(access, store, prisma);
  return { controller, service, signUpload, check, written, erasures };
}

const req = stub<AuthedRequest>({ user: member });
const sendPhoto = (w: ReturnType<typeof world>, key: string) =>
  w.service.send(member, SPACE, 'after the long run', undefined, undefined, {
    key,
    width: 1200,
    height: 900,
  });
/** The status and code a call was refused with. */
async function refusal(p: Promise<unknown>): Promise<[number, string]> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException)
      return [e.getStatus(), String((e.getResponse() as { code?: string }).code)];
    throw e;
  }
  throw new Error('expected the call to be refused');
}

describe('PHOTOS-ON-BE PP-1: a member gets an upload link with the manifest values', () => {
  const handler = CommunityImagesController.prototype.uploadUrl;
  const ctx: any = {
    switchToHttp: () => ({ getRequest: () => ({ user: { id: MEMBER, role: 'student' } }) }),
    getHandler: () => handler,
    getClass: () => CommunityImagesController,
  };

  it('the upload route runs auth, roles and the community guard, and a member passes the last two', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      JwtAuthGuard,
      RolesGuard,
      CommunityFeatureFlagGuard,
    ]);
    expect([
      new RolesGuard(new Reflector()).canActivate(ctx),
      new CommunityFeatureFlagGuard(new Reflector()).canActivate(ctx),
    ]).toEqual([true, true]);
  });

  it('signs one upload for the member in that space and records its erasure first', async () => {
    const w = world();
    const out = await w.controller.uploadUrl(req, SPACE, dto);
    expect(w.signUpload).toHaveBeenCalledWith(MEMBER, SPACE);
    expect(out.key.startsWith(`${MEMBER}/${SPACE}-`)).toBe(true);
    expect(out).not.toHaveProperty('sweep_at');
    expect(w.erasures).toEqual([
      expect.objectContaining({ kind: 'image_upload', target: out.key }),
    ]);
  });
});

describe('PHOTOS-ON-BE PP-2: a photo send reaches the photo check, which fails closed without its key', () => {
  it('reads the upload, then answers 503 PHOTO_CHECK_UNAVAILABLE and writes nothing', async () => {
    const w = world();
    const { key } = await w.controller.uploadUrl(req, SPACE, dto);
    const out = await refusal(sendPhoto(w, key));
    expect(out).toEqual([503, 'PHOTO_CHECK_UNAVAILABLE']);
    expect(w.check).toHaveBeenCalledWith(key, MEMBER);
    expect(w.written).not.toHaveBeenCalled();
    await expect(sendPhoto(w, key)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('PHOTOS-ON-BE PP-3: with the switch unset photos are off (so PP-1 and PP-2 are real pins)', () => {
  beforeEach(() => delete process.env.FEATURE_COMMUNITY_IMAGES);

  it('the upload route answers the bare 404 and signs nothing', async () => {
    const w = world();
    await expect(w.controller.uploadUrl(req, SPACE, dto)).rejects.toBeInstanceOf(NotFoundException);
    expect(w.signUpload).not.toHaveBeenCalled();
  });

  it('a send answers 422 community.image.disabled before any storage read', async () => {
    const w = world();
    const p = sendPhoto(w, mintImageKey(MEMBER, SPACE));
    await expect(p).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(await refusal(sendPhoto(w, mintImageKey(MEMBER, SPACE)))).toEqual([
      422,
      'community.image.disabled',
    ]);
    expect(w.check).not.toHaveBeenCalled();
  });
});

describe('PHOTOS-ON-BE PP-4: boot with the manifest values', () => {
  const hard = {
    DATABASE_URL: 'postgres://x',
    DIRECT_URL: 'postgres://x:5432/db',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'srk',
    USDA_API_KEY: 'usda-test-key',
    RECENT_AUTH_SECRET: 'test-recent-auth-secret-at-least-32-chars-long',
    RECENT_AUTH_TTL_MS: '300000',
  };
  const photoWarnings = (env: NodeJS.ProcessEnv): string[] => {
    const warn = jest.fn();
    assertEnv({ ...hard, ...env }, { logger: { log: jest.fn(), error: jest.fn(), warn } });
    return warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('PHOTO_CHECK_UNAVAILABLE'));
  };
  const fromManifest = (): NodeJS.ProcessEnv =>
    Object.fromEntries(
      FROM_MANIFEST.filter((k) => manifestFlags[k] !== 'unset').map((k) => [k, manifestFlags[k]]),
    );

  it('with the key set (as on Fly since 12-10) boot logs no photo warning', () => {
    expect(photoWarnings({ ...fromManifest(), PHOTO_CHECK_OPENAI_API_KEY: 'k-real' })).toEqual([]);
  });

  it('without the key boot still runs and logs one photo warning', () => {
    expect(photoWarnings(fromManifest())).toHaveLength(1);
  });
});
