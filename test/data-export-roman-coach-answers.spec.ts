// COACH-ROMAN-CLIENT-BE, point h: what Roman told a coach about a client is left out of the coach's own data export, as
// coach briefs are: the turn stays, its text does not, and the mark on it is never exported.
import { DataExportService } from '../src/data-export/data-export.service';
import type { PrismaService } from '../src/prisma.service';

type Row = Record<string, unknown>;
type Args = { where: Row; select?: Record<string, true> };
function stub<T>(value: unknown): T {
  return value as T;
}

const COACH = 'coach-1';
const said = (id: string, minute: number, content: string, copilot: unknown): Row => ({
  ...{ id, session_id: 's-1', user_id: COACH, role: 'roman', content, copilot },
  created_at: new Date(Date.UTC(2026, 11, 24, 10, minute)),
});
const MESSAGES = [
  said('m-client', 1, 'Sarah did 5 of 7 workouts.', { about: 'client-9' }),
  said('m-names', 2, 'You have two clients called Sarah.', { about: ['client-9', 'client-8'] }),
  said('m-held', 3, 'Sarah has not allowed AI help.', { about: 'client-9', held: true }),
  said('m-path', 4, 'Keep going.', { question_id: null, sources: [], suggestion_id: null }),
  said('m-plain', 5, 'Plan a deload.', null),
];

const prisma = new Proxy(
  {},
  {
    get(_own, name) {
      if (typeof name !== 'string' || name.startsWith('$') || name === 'then') return undefined;
      const shown = (row: Row, select: Args['select']) =>
        Object.fromEntries(Object.keys(select ?? row).map((key) => [key, row[key]]));
      return {
        findUnique: async () => (name === 'user' ? { id: COACH, email: 'u@example.test' } : null),
        findMany: async ({ where, select }: Args) =>
          name === 'romanMessage' && !where.AND ? MESSAGES.map((m) => shown(m, select)) : [],
      };
    },
  },
);

it("a coach's export holds the turns about a client without their text, and every other reply whole", async () => {
  const svc = new DataExportService(stub<PrismaService>(prisma));
  const build = stub<(...a: string[]) => Promise<{ buffer: Buffer }>>(
    Reflect.get(svc, '_buildArchive'),
  );
  const { buffer } = await build.call(svc, COACH, '00000000-0000-4000-8000-000000000001');
  const rows: Row[] = JSON.parse(buffer.toString('utf8')).roman_messages;
  expect(rows.map((r) => [r.id, r.content])).toEqual([
    ['m-client', null],
    ['m-names', null],
    ['m-held', null],
    ['m-path', 'Keep going.'],
    ['m-plain', 'Plan a deload.'],
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/copilot|client-9|Sarah/);
});
