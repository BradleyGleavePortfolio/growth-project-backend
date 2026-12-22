/**
 * LO round 1 on b#1325. A coach has three clients with no name. GET /coach/clients is the list the
 * phone draws the Clients screen, the client search, "Start a conversation" and the picker of the
 * day plan from. None of them draws the email, so the row's label must tell the three apart.
 *
 * `label` is the phone's own rule: rosterDisplayName in src/utils/coach/clientRoster.ts and
 * programsApi.assignableClients both draw the name, and the email only where the name is blank.
 */
import { CoachService } from '../src/coach/coach.service';

type Row = { id: string; name: string; email: string };
const label = (r: Row) => r.name.trim() || r.email;
const row = (id: string, name: string): Row => ({ id, name, email: `${id}@example.com` });

async function drawn(rows: Row[]): Promise<string[]> {
  const prisma = { user: { findMany: async () => rows } };
  const service = new CoachService(
    ...([prisma] as unknown as ConstructorParameters<typeof CoachService>),
  );
  return ((await service.getClients('co1')) as unknown as Row[]).map(label);
}

describe("LO-1325-r1, the coach's client list with three clients who have no name", () => {
  it('tells the three apart', async () => {
    const labels = await drawn([row('ann', ''), row('bea', ''), row('cat', '')]);
    expect(new Set(labels).size).toBe(3);
  });

  it('a real name reads as it is (control)', async () => {
    expect(await drawn([row('ann', 'Sam Lee'), row('bea', 'Kim Park')])).toEqual([
      'Sam Lee',
      'Kim Park',
    ]);
  });
});
