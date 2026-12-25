/**
 * COACH-COUNT-BE point 3, live: the business name a coach saves on Business profile is the one a
 * client reads on the invite page, whichever code of that coach the client was given.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.brk-name';
import { PrismaService } from '../../src/prisma.service';
import { TeamService } from '../../src/team/team.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('invite-page-business-name-rls: CI=true but no TEST_DATABASE_URL.');
}

(DB_URL ? describe : describe.skip)('the business name on the invite page', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const codes = new InviteCodesService(
    prisma,
    stub<never>(quiet),
    stub<never>(quiet),
    stub<never>(quiet),
  );
  const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
  afterAll(() => prisma.$disconnect());

  /** A coach who saved a name on Business profile, and the link that coach shares. */
  const coach = async () => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Own Name',
        role: 'coach',
      },
    });
    const link = (await codes.getOrCreateDefaultForCoach(id)).invite_code;
    await team.upsertProfile(id, { business_name: 'Saved Name' });
    return { id, link };
  };
  const read = async (code: string) => {
    const page = await codes.previewCode(code);
    return page.valid ? page.business_name : 'no page';
  };

  it('pin: by the coach link', async () => {
    const { link } = await coach();
    expect(await read(link)).toBe('Saved Name');
  });

  it('by a code the coach made', async () => {
    const { id } = await coach();
    const { code } = await codes.createForCoach(id, {});
    expect(await read(code)).toBe('Saved Name');
  });

  it('by the coach link from before a rotation, while it still works', async () => {
    const { id, link } = await coach();
    await codes.rotateDefaultCode(id, 24 * 3600 * 1000, link);
    expect(await read(link)).toBe('Saved Name');
  });
});
