/** THROWAWAY (never merge): attacks on TOUR-KEEP-BE with real connections. */
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { PrismaService } from '../../src/prisma.service';
import { PreferencesService } from '../../src/users/preferences.service';
import { stub } from '../utils/trial-fakes';
import { OldPreferencesService } from './zz-old-preferences.service';
const url = `${(process.env.TEST_DATABASE_URL ?? '').split('?')[0]}?connection_limit=12`;
const say = (t: string) => process.stderr.write(`ATTACK ${t}\n`);
type A = { units: string; motivationalTone: string; tour: { skipped: boolean; seen: string[] } };
describe('ATTACK', () => {
  const prisma = new PrismaService({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  const svc = new PreferencesService(prisma);
  const old = new OldPreferencesService(prisma);
  const sql: string[] = [];
  stub<{ $on: (e: string, f: (q: { query: string }) => void) => void }>(prisma).$on('query', (q) => sql.push(q.query));
  const person = async (role: 'student' | 'coach' = 'student') => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'P', role } });
    return id;
  };
  const read = async (id: string) => stub<A>(await svc.getPreferences(id));
  const p = async (id: string, b: object) => stub<A>(await svc.patchPreferences(id, b));
  const o = async (id: string, b: object) => stub<A>(await old.patchPreferences(id, b));
  const Q = 'aeiou'.split('').map((c) => `${c}_tip`);
  afterAll(() => prisma.$disconnect());

  it('old server against new statement, no row, 200 rounds: no P2002, nothing lost', async () => {
    let skippedInAnswer = 0;
    for (let i = 0; i < 200; i += 1) {
      const id = await person();
      const [, , a] = await Promise.all([o(id, { units: 'metric' }), p(id, { tour: { skipped: true } }), p(id, { tour: { seen: ['story'] } })]);
      skippedInAnswer += Number(a.tour.skipped);
      expect(await read(id)).toMatchObject({ units: 'metric', tour: { skipped: true, seen: ['story'] } });
    }
    say(`a) 200 rounds, the tip came after the skip in ${skippedInAnswer}`);
  }, 120_000);

  it('a row that is there: five tips, a skip and a body with both at once, 200 rounds', async () => {
    const orders = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = await person();
      await p(id, { tour: { seen: ['story'] } });
      await Promise.all([
        ...Q.map((t) => p(id, { tour: { seen: [t, 'story'] } })),
        p(id, { tour: { skipped: true } }),
        p(id, { units: 'metric', tour: { seen: ['both'] } }),
      ]);
      const now = await read(id);
      expect([now.units, now.tour.skipped, [...now.tour.seen].sort()]).toEqual(['metric', true, [...Q, 'both', 'story'].sort()]);
      expect(now.tour.seen[0]).toBe('story');
      orders.add(now.tour.seen.join());
    }
    say(`b) 200 rounds, ${orders.size} orders of arrival`);
  }, 120_000);

  it('a restart against tips and a skip, 200 rounds: no error, never a text twice, story is there', async () => {
    const ends = new Map<string, number>();
    for (let i = 0; i < 200; i += 1) {
      const id = await person();
      await p(id, { tour: { seen: ['home', 'train'], skipped: true } });
      await Promise.all([p(id, { tour: { restart: true, seen: ['story'] } }), p(id, { tour: { seen: ['food'] } }), p(id, { tour: { skipped: true } })]);
      const { tour } = await read(id);
      expect(new Set(tour.seen).size).toBe(tour.seen.length);
      expect(tour.seen[0]).toBe('story');
      const k = JSON.stringify(tour);
      ends.set(k, (ends.get(k) ?? 0) + 1);
    }
    say(`c) ${JSON.stringify([...ends])}`);
  }, 120_000);

  it('the server of main on a row with a tour: reads it, writes the units, and the tour stays', async () => {
    const id = await person('coach');
    await p(id, { tour: { skipped: true, seen: ['story'] } });
    expect(await old.getPreferences(id)).not.toHaveProperty('tour');
    expect(await o(id, { units: 'metric' })).not.toHaveProperty('tour');
    expect(await read(id)).toMatchObject({ units: 'metric', tour: { skipped: true, seen: ['story'] } });
    const fresh = await person();
    await prisma.$executeRaw`INSERT INTO "UserPreferences" ("id", "user_id", "updated_at") VALUES (${randomUUID()}, ${fresh}, now())`;
    expect((await read(fresh)).tour).toEqual({ skipped: false, seen: [] });
    say('d) held');
  });

  it('what goes to the database', async () => {
    const id = await person();
    const count = async (f: () => Promise<unknown>) => {
      sql.length = 0;
      await f();
      await new Promise((r) => setTimeout(r, 50));
      return sql.map((q) => q.trim().split(/\s+/).slice(0, 3).join(' '));
    };
    const out = {
      onlyTour: await count(() => p(id, { tour: { seen: ['story'] } })),
      nothing: await count(() => p(id, { tour: [] })),
      others: await count(() => p(id, { units: 'metric' })),
      both: await count(() => p(id, { units: 'metric', tour: { skipped: true } })),
      read: await count(() => svc.getPreferences(id)),
    };
    say(`e) ${JSON.stringify(out)}`);
    expect(out.onlyTour).toHaveLength(1);
  });

  it('bodies that try to break it', async () => {
    const id = await person();
    const long = Array.from({ length: 5000 }, (_, i) => `tip_${i}`);
    const parse = (t: string) => JSON.parse(t) as object;
    for (const tour of [
      parse('{"__proto__":{"skipped":true,"seen":["story"]}}'), parse('{"constructor":{"skipped":true}}'),
      ["a'); DROP TABLE x; --"], { seen: ["a'); DROP TABLE x; --", '{a,b}', 'NULL', '{}', 'a\u0000b'] }, 'restart', '', true, 0,
    ]) expect(await p(id, { tour })).toMatchObject({ tour: { skipped: false, seen: [] } });
    expect((await p(id, { tour: { seen: ['null', 'true'] } })).tour.seen).toEqual(['null', 'true']);
    const t0 = Date.now();
    expect((await p(id, { tour: { seen: long } })).tour.seen).toHaveLength(60);
    say(`f) held, 5000 ids in ${Date.now() - t0} ms`);
  });

  it('the row goes with the account', async () => {
    const [id, other] = [await person(), await person()];
    for (const w of [id, other]) await p(w, { tour: { skipped: true, seen: ['story'] } });
    const quiet = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => 'not_configured') });
    type D = ConstructorParameters<typeof AccountDeletionService>;
    const deletion = new AccountDeletionService(
      prisma, stub<D[1]>({ write: async () => undefined }), stub<D[2]>({ get: () => undefined }),
      stub<D[3]>({ getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) }), stub<D[4]>(quiet),
      stub<D[5]>({ collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0, byKind: {} }) }),
      stub<D[6]>({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) }),
      stub<D[7]>({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    );
    await deletion.finalizeUserDeletion(id, { mode: 'admin' });
    const left = await prisma.$queryRaw<{ user_id: string }[]>`SELECT "user_id" FROM "UserPreferences" WHERE "user_id" IN (${id}, ${other})`;
    expect(left).toEqual([{ user_id: other }]);
    say('g) held');
  });
});
