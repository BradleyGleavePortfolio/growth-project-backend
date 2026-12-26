// @ts-nocheck
jest.mock('../../src/checkout/dunning-v2/unpaid-plan-pieces', () => jest.requireActual('../../src/checkout/dunning-v2/lo-mut-pieces'));
jest.mock('../../src/checkout/dunning-v2/dunning-lockout.guard', () => jest.requireActual('../../src/checkout/dunning-v2/lo-mut-guard'));
import { ForbiddenException } from '@nestjs/common';
import {
  DunningLockoutGuard,
  isAllowedWhileLocked,
  isCoachThreadOperationWhileLocked,
  isPrivacyOperationWhileLocked,
  normalizePath,
} from '../../src/checkout/dunning-v2/dunning-lockout.guard';
import { LOCKED_DUNNING_CODE } from '../../src/checkout/dunning-v2/dunning-v2.cadence';

// R66 gate 4 (lockout middleware): non-billing routes 403 when LOCKED;
// billing/auth/health/Roman-chat allowed. Plus the pure path helpers.

function makePrismaStub(lockedRow: any, otherPurchases: any[] = []) {
  return {
    dunningState: {
      findFirst: jest.fn(async () => lockedRow),
    },
    clientPurchase: {
      findMany: jest.fn(async () => otherPurchases),
    },
  } as any;
}

const CASES = [];
const collect = Object.assign((name, fn) => void CASES.push([name, fn]), {
    each: (rows) => (name, fn) => rows.forEach((r) => CASES.push([name.replace('%s', String([].concat(r)[0])), () => fn(...[].concat(r))])),
  });
describe('REFUND-KEEPS-FILES-BE: a locked client opens a file that a purchase refunded in full delivered', () => {
  const FILE = '4f2c9a1e-0b7d-4c35-9a53-6d1f0e8b7a21';
  const LINK = `/api/v1/client/media/${FILE}/signed-url`;
  /** A guard whose database holds this lock, this grant and this drop, and what it was asked. */
  const world = (lock: object | null, grant: object | null, drop: object | null) => {
    const prisma = {
      ...makePrismaStub(lock),
      clientAssetGrant: { findFirst: jest.fn(async () => grant) },
      scheduledDrop: { findFirst: jest.fn(async () => drop) },
    };
    const guard = new DunningLockoutGuard(prisma);
    const ask = (method: string | undefined, path: string) => {
      const request = { method, path, user: { id: 'u1' } };
      return guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as any);
    };
    return { prisma, ask };
  };
  const [LOCK, GRANT, DROP] = [{ id: 'd1', purchase_id: 'p1' }, { id: 'g1' }, { id: 's1' }];
  const refused = { response: expect.objectContaining({ code: LOCKED_DUNNING_CODE }) };

  collect('opens the link of that file, asked for this client alone', async () => {
    const { prisma, ask } = world(LOCK, GRANT, DROP);
    await expect(ask('GET', LINK)).resolves.toBe(true);
    expect(prisma.clientAssetGrant.findFirst.mock.calls).toEqual([
      [
        expect.objectContaining({
          where: { client_id: 'u1', media_asset_id: FILE, revoked_at: null },
        }),
      ],
    ]);
    expect(prisma.scheduledDrop.findFirst.mock.calls).toEqual([
      [
        expect.objectContaining({
          where: expect.objectContaining({
            materialised_ref: 'g1',
            client_purchase: expect.objectContaining({ client_user_id: 'u1' }),
          }),
        }),
      ],
    ]);
  });

  collect('pin: a file the client does not hold, and one no refund delivered, stay locked', async () => {
    await expect(world(LOCK, null, DROP).ask('GET', LINK)).rejects.toMatchObject(refused);
    await expect(world(LOCK, GRANT, null).ask('GET', LINK)).rejects.toMatchObject(refused);
  });

  collect.each([
    ['HEAD', LINK],
    ['POST', LINK],
    ['DELETE', LINK],
    [undefined, LINK],
    ['GET', `${LINK}/`],
    ['GET', `${LINK}/more`],
    ['GET', `/api/v1/client/media/${FILE}`],
    ['GET', '/api/v1/client/media'],
    ['GET', '/api/v1/client/media/me/signed-url'],
    ['GET', `/api/v1/client/media/${FILE}%2f${FILE}/signed-url`],
    ['GET', `/api/v1/coach/media/${FILE}/signed-url`],
    ['GET', `/api/v1/more/client/media/${FILE}/signed-url`],
  ])('pin: %s %s stays locked and no file is asked for', async (method, path) => {
    const { prisma, ask } = world(LOCK, GRANT, DROP);
    await expect(ask(method, path)).rejects.toMatchObject(refused);
    expect(prisma.clientAssetGrant.findFirst).not.toHaveBeenCalled();
  });

  collect('a question that fails opens nothing: the fault goes on as a fault', async () => {
    for (const table of ['clientAssetGrant', 'scheduledDrop'] as const) {
      const { prisma, ask } = world(LOCK, GRANT, DROP);
      prisma[table].findFirst.mockRejectedValue(new Error('no answer'));
      await expect(ask('GET', LINK)).rejects.toThrow('no answer');
    }
  });

  collect('pin: a client who is not locked is not asked about a file', async () => {
    const { prisma, ask } = world(null, GRANT, DROP);
    await expect(ask('GET', LINK)).resolves.toBe(true);
    expect(prisma.clientAssetGrant.findFirst).not.toHaveBeenCalled();
  });
});

describe('LO guard', () => {
  const run = async () => {
    for (const [name, fn] of CASES) {
      try { await fn(); } catch (e) { return name; }
    }
    return null;
  };
  beforeAll(() => void (process.env.FEATURE_DUNNING_V2 = 'true'));
  afterEach(() => void delete process.env.LO_MUT);
  it('nothing undone: green', async () => {
    const red = await run();
    process.stdout.write(`GUARD nothing | ${CASES.length} cases | ${red}\n`);
    expect(red).toBeNull();
  });
  it.each([['g1', 'GET only'], ['g2', 'nothing before the path'], ['g3', 'nothing after it'], ['g7', 'one uuid'], ['g4', 'a fault opens'], ['g5', 'a fault looks like a refusal'], ['g6', 'never asked'], ['k1', 'own grant'], ['k3', 'not taken away'], ['k5', 'own purchase']])('undone %s %s', async (id, what) => {
    process.env.LO_MUT = id;
    const red = await run();
    process.stdout.write(`GUARD ${id} ${what} | ${red ? `RED ${red}` : 'STAYED GREEN'}\n`);
    expect(red).not.toBeNull();
  });
});
