// @ts-nocheck
// Review seat LS round 1 of #1449, throwaway: never merge.
import { ForbiddenException } from '@nestjs/common';
import {
  DunningLockoutGuard,
  isAllowedWhileLocked,
  isCoachThreadOperationWhileLocked,
  isPrivacyOperationWhileLocked,
  normalizePath,
} from '../../src/checkout/dunning-v2/dunning-lockout.guard';
import { LOCKED_DUNNING_CODE } from '../../src/checkout/dunning-v2/dunning-v2.cadence';

const CASES = new Map<string, () => Promise<unknown>>();
const named = (name, fn) => { CASES.set(name, fn); it(name, fn); };
const EACH = (rows, fn) => rows.forEach(([m, p]) => named(`pin: ${m} ${p} stays locked and no file is asked for`, () => fn(m, p)));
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
describe('REFUND-KEEPS-FILES-BE: a locked client opens a file that a purchase refunded in full delivered', () => {
  const FILE = '4f2c9a1e-0b7d-4c35-9a53-6d1f0e8b7a21';
  const LINK = `/api/v1/client/media/${FILE}/signed-url`;
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, FEATURE_DUNNING_V2: 'true' });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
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

  named('opens the link of that file, asked for this client alone', async () => {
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

  named('pin: a file the client does not hold, and one no refund delivered, stay locked', async () => {
    await expect(world(LOCK, null, DROP).ask('GET', LINK)).rejects.toMatchObject(refused);
    await expect(world(LOCK, GRANT, null).ask('GET', LINK)).rejects.toMatchObject(refused);
  });

  EACH([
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
  ], async (method, path) => {
    const { prisma, ask } = world(LOCK, GRANT, DROP);
    await expect(ask(method, path)).rejects.toMatchObject(refused);
    expect(prisma.clientAssetGrant.findFirst).not.toHaveBeenCalled();
  });

  named('a question that fails opens nothing: the fault goes on as a fault', async () => {
    for (const table of ['clientAssetGrant', 'scheduledDrop'] as const) {
      const { prisma, ask } = world(LOCK, GRANT, DROP);
      prisma[table].findFirst.mockRejectedValue(new Error('no answer'));
      await expect(ask('GET', LINK)).rejects.toThrow('no answer');
    }
  });

  named('pin: a client who is not locked is not asked about a file', async () => {
    const { prisma, ask } = world(null, GRANT, DROP);
    await expect(ask('GET', LINK)).resolves.toBe(true);
    expect(prisma.clientAssetGrant.findFirst).not.toHaveBeenCalled();
  });
});

const id = '4f2c9a1e-0b7d-4c35-9a53-6d1f0e8b7a21';
const F = `/api/v1/client/media/${id}`;
const pin = (m, p) => `pin: ${m} ${p} stays locked and no file is asked for`;
describe('undone alone', () => {
  beforeEach(() => { jest.replaceProperty(process, 'env', { ...process.env, FEATURE_DUNNING_V2: 'true' }); });
  afterEach(() => { jest.restoreAllMocks(); });
  it.each([
    ['G1', pin('POST', `${F}/signed-url`)], ['G1', pin('HEAD', `${F}/signed-url`)],
    ['G2', pin('GET', '/api/v1/client/media/me/signed-url')],
    ['G3', pin('GET', `/api/v1/more/client/media/${id}/signed-url`)],
    ['G4', pin('GET', `${F}/signed-url/more`)],
    ['G5', 'a question that fails opens nothing: the fault goes on as a fault'],
    ['G6', 'a question that fails opens nothing: the fault goes on as a fault'],
    ['G7', 'opens the link of that file, asked for this client alone'],
    ['G8', 'pin: a client who is not locked is not asked about a file'],
    ['P21', 'pin: a file the client does not hold, and one no refund delivered, stay locked'],
    ['P25', 'pin: a file the client does not hold, and one no refund delivered, stay locked'],
    ['P20', 'opens the link of that file, asked for this client alone'],
    ['P18', 'opens the link of that file, asked for this client alone'],
    ['P19', 'opens the link of that file, asked for this client alone'],
    ['P22', 'opens the link of that file, asked for this client alone'],
  ])('%s turns red: %s', async (b, name) => {
    process.env.BRK = b;
    let red = '';
    try { await CASES.get(name)(); } catch (e) { red = String(e.message).split('\n').filter(Boolean).slice(0, 1).join(' '); } finally { delete process.env.BRK; }
    process.stdout.write(`LSBRK ${b} | ${name} | ${red ? 'RED ' + red : 'GREEN'}\n`);
    expect(red).not.toBe('');
  });
});
