/**
 * CONSENTV7 (K2-6): every grant the ledger records is exactly the version whose text the client was
 * shown, and older grants keep their text on file and are never rewritten (owner 57c; "cisis-old-consent
 * - op 1"). Since ROMAN-QUIET-BE the text shown is one of four: client-ai-v4 / v5, or v14 / v15 for
 * ?variant=health_notes. Real HTTP over the real controller and service, the ledger on the shared in-memory
 * stand-in. Ledger RLS (another person's rows): test/rls/ai-processing-consent-ledger-rls.spec.ts.
 *
 * Table: live grant (none, v4 to v15) x action x ?variant=.
 *   allow      GET (no grant) or DELETE (live grant) offers `memory_copy`; POST it.
 *   memory on  a live base grant: GET offers `upgrade` = `memory_copy`; POST it.
 *   memory off a live memory grant: POST the base copy the app shows.
 * Each row checks the copy a live grant reads, the version offered, the one recorded and its digest, the
 * memory offer the response carries next, and that every earlier row is unchanged.
 */
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { type DynamicModule, type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { PrismaService } from '../../src/prisma.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { AiConsentModule } from '../../src/ai-consent/ai-consent.module';
import { FakeLedgerPrisma } from './_support/fake-ledger-prisma';

// The pinned digests (docs/ai-consent-ledger.md; the mobile consent stack pins the same).
const SHA: Record<string, string> = {
  'client-ai-v4': 'fbf821401d4313c6a301a6cc08d3870bb117c293fbb970e321bf87f49abe34f4',
  'client-ai-v5': '8c19fca94c2455094c47b1802bb6693aff47d24c7b6df3b256d0a0e8e90fe8ee',
  'client-ai-v6': '52066998fbccac128c78a68dc19c45c4e067d169c4b3e5aaaa0d7821a7a1ee38',
  'client-ai-v7': '15c1b92f0c68e485d8e2c4d399c00eeb17a16291da8fae636260e085cada0842',
  'client-ai-v8': 'af4cc4fa55aa72cab8e7c6cdcee881d6ba1f448df048088e47acd5e7d479e0ef',
  'client-ai-v9': '16074f18ce0e985e35ba7cfb3f12233cd993159585a35759c4580a730ed3c9dd',
  'client-ai-v10': '61ea52ec78fed32eae4df3ac74e696677cd78fcba0ab96266bbffae1f4e0be04',
  'client-ai-v11': 'fe3d8e294d1fc0d4868fb20969fdb9528c4f19a13a94a0339da87efc384b7b28',
  'client-ai-v12': '8f29d9a5185e3fbe01c1e4b3de445d1057b5cbe1c44e10568c81a805e8b9aac0',
  'client-ai-v13': '495b3c623df2b09c74c7163388a8e56abfc90469896537d7a785bd4fc4fd434d',
  'client-ai-v14': 'bb2afc9a4bcecd760a59dc4aec62067c1649d05b57c64b49290319cbdcf911fb',
  'client-ai-v15': '8159853f155221ada837902e05cd4ad696ecdc2ebaad169f8d2a099d9caab2e5',
};
const ENV = ['FEATURE_AI_CONSENT_LEDGER_ENABLED', 'FEATURE_ROMAN_MEMORY'];
const HEALTH = 'health_notes';
const MEMORY = ['v5', 'v7', 'v9', 'v10', 'v11', 'v15'];
const NAMES_NOTES = ['v10', 'v11', 'v12', 'v13', 'v14', 'v15'];
type Action = 'allow' | 'memory on' | 'memory off';
type Res = { status: number; body: Record<string, any> };
const v = (n: string | null): string | null => (n ? `client-ai-${n}` : null);

// [live grant, action, ?variant=, copy a live grant reads, version offered and recorded (null: none)]
const ROWS = ['', 'safety_exception', 'crisis_alert', HEALTH].flatMap((ask) =>
  ['none', ...Array.from({ length: 12 }, (_, i) => `v${i + 4}`)].flatMap((live) => {
    const memory = MEMORY.includes(live);
    const notes = ask === HEALTH && NAMES_NOTES.includes(live);
    const base = notes ? 'v14' : 'v4';
    const upgrade = ask === HEALTH ? 'v15' : 'v5';
    const reads = memory ? (notes ? 'v15' : 'v5') : base;
    const rows: [string, Action, string, string, string | null][] = [
      [live, 'allow', ask, reads, upgrade],
      [live, 'memory on', ask, reads, live === 'none' || memory ? null : upgrade],
      [live, 'memory off', ask, reads, memory ? base : null],
    ];
    return rows;
  }),
);

describe('CONSENTV7: the memory-on grant records the text the client was shown', () => {
  const saved = ENV.map((k) => process.env[k]);
  let fake: FakeLedgerPrisma;
  let app: INestApplication;
  let baseUrl = '';

  async function call(method: string, path: string, user = 'u_a', body?: unknown): Promise<Res> {
    const res = await fetch(`${baseUrl}/me/ai-consent${path}`, {
      method,
      headers: { 'x-test-user': user, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  const post = (version: string, q = '', user = 'u_a') =>
    call('POST', `/roman${q}`, user, { version, copy_sha256: SHA[version] });

  beforeEach(async () => {
    ENV.forEach((k) => (process.env[k] = 'true'));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    fake = new FakeLedgerPrisma();
    const providers = [{ provide: PrismaService, useValue: fake }];
    const prismaModule: DynamicModule = {
      module: class P {},
      global: true,
      providers,
      exports: [PrismaService],
    };
    const moduleRef = await Test.createTestingModule({ imports: [prismaModule, AiConsentModule] })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: { switchToHttp: () => { getRequest: () => Record<string, any> } }) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = { id: req.headers['x-test-user'], role: 'student', coach_id: 'coach_1' };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    ENV.forEach((k, i) =>
      saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]),
    );
  });

  const title = 'live %s, %s, ?variant=%s: reads %s, records %s';
  it.each(ROWS)(title, async (live, action, ask, reads, rec) => {
    const next = action === 'memory off' && rec ? (ask === HEALTH ? 'v15' : 'v5') : null;
    const grant = live === 'none' ? null : v(live);
    if (grant) expect((await post(grant)).status).toBe(200);
    const before = fake.rows.map((r) => ({ ...r }));
    const q = ask ? `?variant=${ask}` : '';
    const s =
      grant && action === 'allow' ? await call('DELETE', `/roman${q}`) : await call('GET', q);
    if (grant && action !== 'allow') expect(s.body.copy.version).toBe(v(reads));
    const base = action === 'memory on' && s.body.scope === 'base';
    if (base) expect(s.body.upgrade).toEqual(s.body.memory_copy);
    const offer =
      action === 'allow' || base
        ? s.body.memory_copy
        : action === 'memory off' && s.body.scope === 'memory'
          ? { version: v(rec), sha256: SHA[v(rec) ?? ''] }
          : null;
    expect(offer?.version ?? null).toBe(v(rec));
    if (offer) {
      expect(offer.sha256).toBe(SHA[offer.version]);
      const r = await call('POST', `/roman${q}`, 'u_a', {
        version: offer.version,
        copy_sha256: offer.sha256,
      });
      expect(r.body).toMatchObject({ granted: true, version: offer.version });
      expect(r.body.memory_copy?.version ?? null).toBe(v(next));
      expect(r.body.upgrade?.version ?? null).toBe(v(next));
      const last = fake.rows[fake.rows.length - 1];
      expect(last).toMatchObject({
        action: 'grant',
        consent_version: offer.version,
        copy_sha256: offer.sha256,
      });
    }
    expect(fake.rows.slice(0, before.length)).toEqual(before);
    expect(fake.rows).toHaveLength(
      before.length + (offer ? 1 : 0) + (grant && action === 'allow' ? 1 : 0),
    );
  });

  it("the ask never reaches another user's ledger: the subject is always the caller", async () => {
    await post('client-ai-v4');
    const mine = fake.rows.map((r) => ({ ...r }));
    expect((await call('DELETE', `/roman?variant=${HEALTH}`, 'u_b')).body).toMatchObject({
      state: 'not_granted',
    });
    expect((await post('client-ai-v7', `?variant=${HEALTH}`, 'u_b')).body).toMatchObject({
      version: 'client-ai-v5',
    });
    expect(fake.rows.filter((r) => r.user_id === 'u_a')).toEqual(mine);
    expect(fake.rows[fake.rows.length - 1].consent_version).toBe('client-ai-v7');
    const a = (await call('GET', `?variant=${HEALTH}`)).body;
    expect(a).toMatchObject({
      granted: true,
      version: 'client-ai-v4',
      upgrade: { version: 'client-ai-v15' },
    });
  });
});
