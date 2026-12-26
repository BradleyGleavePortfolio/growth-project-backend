// B-TEST LS-1271R2 B2 (b#1271, round 2): a public space's copy of a photo safety alert (FR-1152R3, owner rule D)
// goes to the space's coach whoever coaches the poster, and the Command Center returns the poster's full stored name
// with it (command-center.service.ts queueItem `client_name`, on GET /coach/command-center/action-queue and
// /action-queue/:alertId). The card's own line already names the first name only. A public space now takes anyone
// signed in by its link, so the space's coach reads there the full name of a person who is in his space only by the
// link and is none of his own. The fix round's rule (OPERATOR RULING 7420874394, LS B1 + LS C1 as one class): every
// coach view shows such a person as members see them, a first name.
// Controls, as main shows: the coach's own client who joined by the link, and a person whose row the link did not
// write (test/space-photo-safety-alerts.spec.ts pins that one), keep the full name; the card line keeps its words.
// The real Command Center service; Prisma faked over rows. The double answers the reads the shared reader makes
// (src/community/link-joiners.ts onlyByLink: the join rows, the space with its coach, each person's coach, team
// rows). No network, no DB.
import type { AdminPtmService } from '../src/admin/ptm/admin-ptm.service';
import type { CoachAlertsService } from '../src/coach/coach-alerts.service';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import type { PrismaService } from '../src/prisma.service';
import type { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { fakeOf } from './ai-egress/ai-egress.fakes';

const WS = 'ws-a';
const SPACE = 'space-p';
const A = 'coach-a'; // owns the public space's community
const B = 'coach-b'; // X's coach; no tie to the space
type Key = 'C' | 'X' | 'S' | 'N';
const NAME: Record<Key, string> = {
  C: 'Cora Ownclient', // A's client, joined by the link
  X: 'Xavi Otherclient', // B's client, joined by the link
  S: 'Sol Nocoach', // no coach, joined by the link
  N: 'Nell Beforelink', // no coach, a row in the space the link did not write
};
const COACH: Record<Key, string | null> = { C: A, X: B, S: null, N: null };
const BY_LINK: Key[] = ['C', 'X', 'S'];
const KEYS = Object.keys(NAME) as Key[];
const first = (k: Key) => NAME[k].split(' ')[0];

// A Prisma where over plain rows: AND/OR/NOT, equality, null, in/notIn/not, a JSON path, `some` over a list
// relation and a nested to-one relation (the matcher of test/space-photo-safety-alerts.spec.ts).
function fits(row: unknown, where: unknown): boolean {
  const r = (row ?? {}) as Record<string, unknown>;
  return Object.entries((where ?? {}) as Record<string, unknown>).every(([k, c]) => {
    if (k === 'AND') return [c].flat().every((x) => fits(r, x));
    if (k === 'OR') return (c as unknown[]).some((x) => fits(r, x));
    if (k === 'NOT') return [c].flat().every((x) => !fits(r, x));
    const v = r[k];
    if (c === null) return v === null || v === undefined;
    if (typeof c !== 'object' || c instanceof Date) return v === c;
    const o = c as Record<string, unknown>;
    if ('path' in o) {
      return (
        (o.path as string[]).reduce<unknown>(
          (x, p) => (x as Record<string, unknown> | null)?.[p],
          v,
        ) === o.equals
      );
    }
    if ('some' in o) return ((v ?? []) as unknown[]).some((x) => fits(x, o.some));
    if ('in' in o || 'notIn' in o || 'not' in o) {
      if ('in' in o && !(o.in as unknown[]).includes(v)) return false;
      if ('notIn' in o && (o.notIn as unknown[]).includes(v)) return false;
      return !('not' in o) || (o.not === null ? v !== null && v !== undefined : v !== o.not);
    }
    return v !== null && typeof v === 'object' && fits(v, o);
  });
}

function world() {
  const users = KEYS.map((k) => ({
    id: `person-${k}`,
    role: 'student',
    coach_id: COACH[k],
    deleted_at: null,
    name: NAME[k],
  }));
  const space = {
    id: SPACE,
    workspace_id: WS,
    visibility: 'public',
    workspace: { coach_id: A },
    memberships: KEYS.map((k) => ({ user_id: `person-${k}`, status: 'active', role: 'student' })),
  };
  const joins = BY_LINK.map((k) => ({ cohort_id: SPACE, user_id: `person-${k}` }));
  // One space copy per poster, written to the space's coach (as CommunitySafetyService.alertLeaders writes them).
  const alerts = KEYS.map((k, i) => ({
    id: `alert-${k}`,
    coach_id: A,
    client_id: `person-${k}`,
    alert_type: 'community_photo_safety',
    severity: 'critical',
    message: 'Urgent safety alert in one of your spaces. Open TGP to see details.',
    payload: { space_id: SPACE },
    created_at: new Date(Date.UTC(2026, 11, 4, 9, i)),
    acknowledged_at: null,
  }));
  const joined = () =>
    alerts.map((a) => ({ ...a, client: users.find((u) => u.id === a.client_id) }));
  const rows =
    <T>(all: () => T[]) =>
    async ({ where }: { where?: unknown } = {}) =>
      all().filter((r) => fits(r, where));
  const prisma = {
    coachAlert: {
      findMany: jest.fn(rows(joined)),
      count: jest.fn(
        async ({ where }: { where?: unknown } = {}) => (await rows(joined)({ where })).length,
      ),
      findFirst: jest.fn(
        async ({ where }: { where?: unknown } = {}) => (await rows(joined)({ where }))[0] ?? null,
      ),
    },
    communityCohort: { findMany: jest.fn(rows(() => [space])) },
    communitySpaceInviteJoin: { findMany: jest.fn(rows(() => joins)) },
    communityMembership: {
      // No team here: every row in the space is a client row.
      findMany: jest.fn(
        rows(() => space.memberships.map((m) => ({ ...m, cohort_id: SPACE, workspace_id: WS }))),
      ),
    },
    user: { findMany: jest.fn(rows(() => users)) },
    romanMessage: { findMany: jest.fn(async () => []) },
  };
  const scope = {
    getAuthorizedClientIds: async (id: string) =>
      users.filter((u) => u.coach_id === id).map((u) => u.id),
    getHeadCoachIdForSubCoach: async () => null,
  };
  return new CommandCenterService(
    fakeOf<PrismaService>(prisma),
    fakeOf<AdminPtmService>({}),
    fakeOf<CoachAlertsService>({}),
    fakeOf<SubCoachScopeService>(scope),
  );
}

describe("B-TEST LS-1271R2 B2: a public space's photo safety alert names a person there only by its link as members see them", () => {
  /** What the space's coach is shown of each poster: on the queue, and on the alert opened by id. */
  const shown = async (): Promise<Record<Key, { queue?: string; byId: string }>> => {
    const center = world();
    const { items } = await center.getActionQueue(A, {});
    const out = {} as Record<Key, { queue?: string; byId: string }>;
    for (const k of KEYS) {
      out[k] = {
        queue: items.find((i) => i.client_id === `person-${k}`)?.client_name,
        byId: (await center.getSafetyAlert(`alert-${k}`, A)).client_name,
      };
    }
    return out;
  };

  it.each(['X', 'S'] as const)(
    "%s, in the space only by its link and none of the coach's own, is named by first name on the queue and on the alert",
    async (k) => {
      expect((await shown())[k]).toEqual({ queue: first(k), byId: first(k) });
    },
  );

  it("control: the coach's own client who joined by the link (C), and N whose row the link did not write, keep the full name", async () => {
    const all = await shown();
    expect(all.C).toEqual({ queue: NAME.C, byId: NAME.C });
    expect(all.N).toEqual({ queue: NAME.N, byId: NAME.N });
  });

  it('control: the card line keeps its approved words, the first name only', async () => {
    const { items } = await world().getActionQueue(A, {});
    expect(items.find((i) => i.client_id === 'person-X')).toMatchObject({
      alert_type: 'community_photo_safety',
      message: `Our safety check stopped a space chat photo from ${first('X')}. Please check in with them today.`,
      space_id: SPACE,
    });
    expect(items).toHaveLength(KEYS.length);
  });
});
