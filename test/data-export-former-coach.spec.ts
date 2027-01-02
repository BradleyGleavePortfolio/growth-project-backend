/**
 * B-DP-4-1 (owner decision 4): when a client moves, the old coach loses
 * everything at once and the history stays with the client.
 *
 * Coach A coached client C, who has moved to coach B; client D is still A's.
 * The real DataExportService._buildArchive runs against an in-memory store.
 * A's own export leaves out every row about C, keeps D's rows and A's rows
 * about no client; C's own export still has the history with A.
 */
import type { PrismaService } from '../src/prisma.service';
import { DataExportService } from '../src/data-export/data-export.service';
import { SubCoachesService } from '../src/sub-coaches/sub-coaches.service';
import type { TeamService } from '../src/team/team.service';

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Row[]).some((w) => matches(row, w));
    if (key === 'AND') return (want as Row[]).every((w) => matches(row, w));
    if (want === null) return row[key] === null || row[key] === undefined;
    if (typeof want === 'object' && 'in' in want)
      return (want as { in: unknown[] }).in.includes(row[key]);
    if (typeof want === 'object' && 'gte' in want)
      return row[key] instanceof Date && row[key] >= (want as { gte: Date }).gte;
    if (typeof want === 'object' && 'lte' in want)
      return row[key] instanceof Date && row[key] <= (want as { lte: Date }).lte;
    if (typeof want === 'object' && 'path' in want)
      return (row[key] as Row)?.[(want as { path: string[] }).path[0]] === (want as Row).equals;
    if (typeof want === 'object' && 'gt' in want)
      return String(row[key]) > String((want as { gt: unknown }).gt);
    if (typeof want === 'object') return false;
    return row[key] === want;
  });
}

const A = 'coach-a';
const B = 'coach-b';
const C = 'client-moved';
const D = 'client-current';

const users: Row[] = [
  { id: A, email: 'a@example.test', role: 'coach', coach_id: null, deleted_at: null },
  { id: B, email: 'b@example.test', role: 'coach', coach_id: null, deleted_at: null },
  { id: C, email: 'c@example.test', role: 'student', coach_id: B, deleted_at: null },
  { id: D, email: 'd@example.test', role: 'student', coach_id: A, deleted_at: null },
];

const tables: Record<string, Row[]> = {
  user: users,
  mealPlan: [
    { id: 'mp-c', coach_id: A, client_id: C, notes: 'C plan' },
    { id: 'mp-d', coach_id: A, client_id: D, notes: 'D plan' },
    { id: 'mp-template', coach_id: A, client_id: null, notes: 'template' },
  ],
  coachNudge: [
    { id: 'cn-c', coach_id: A, client_id: C, body: 'C nudge' },
    { id: 'cn-d', coach_id: A, client_id: D, body: 'D nudge' },
  ],
  messageDraft: [
    { id: 'md-c', coach_id: A, client_id: C, body: 'C draft' },
    { id: 'md-d', coach_id: A, client_id: D, body: 'D draft' },
  ],
  coachClientNote: [
    { id: 'n-c', coach_id: A, client_id: C, body: 'C private note', agreed: false },
    { id: 'n-d', coach_id: A, client_id: D, body: 'D private note', agreed: true },
    { id: 'n-other', coach_id: B, client_id: D, body: 'Other coach on D', agreed: false },
  ],
  coachGuideline: [
    { id: 'cg-c', coach_id: A, client_id: C, body: 'C guideline' },
    { id: 'cg-d', coach_id: A, client_id: D, body: 'D guideline' },
  ],
  coachMessage: [
    { id: 'm-a-c', sender_id: A, coach_id: A, client_id: C, body: 'A to C' },
    { id: 'm-c-a', sender_id: C, coach_id: A, client_id: C, body: 'C to A' },
    { id: 'm-a-d', sender_id: A, coach_id: A, client_id: D, body: 'A to D' },
  ],
  inviteCode: [
    { id: 'ic-c', coach_id: A, accepted_by_user_id: C, accepted_at: 'day', intended_email: 'c@x' },
    { id: 'ic-d', coach_id: A, accepted_by_user_id: D, accepted_at: 'day', intended_email: 'd@x' },
    { id: 'ic-open', coach_id: A, accepted_by_user_id: null, intended_email: 'new@x' },
  ],
};

function store(extra: Record<string, Row[]> = {}): PrismaService {
  const delegate = (name: string) => {
    const findMany = async (args: { where: Row; take?: number }) =>
      (extra[name] ?? tables[name] ?? [])
        .filter((r) => matches(r, args.where))
        .sort((x, y) => (String(x.id) < String(y.id) ? -1 : 1))
        .slice(0, args.take);
    return {
      findMany,
      findFirst: async (args: { where: Row }) => (await findMany(args))[0] ?? null,
      findUnique: async (args: { where: Row }) => (await findMany(args))[0] ?? null,
      create: async (args: { data: Row }) => {
        const row = { id: `${name}-new`, created_at: new Date(), occurred_at: new Date(), ...args.data };
        extra[name]?.push(row);
        return row;
      },
      update: async (args: { where: Row; data: Row }) =>
        Object.assign((await findMany(args))[0], args.data),
      updateMany: async (args: { where: Row; data: Row }) => {
        const hit = (await findMany(args)).map((r) => Object.assign(r, args.data));
        return { count: hit.length };
      },
      deleteMany: async (args: { where: Row }) => {
        const all = extra[name] ?? tables[name] ?? [];
        const hit = all.filter((r) => matches(r, args.where));
        for (const r of hit) all.splice(all.indexOf(r), 1);
        return { count: hit.length };
      },
    };
  };
  const prisma: object = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === '$transaction') return (fn: (tx: object) => unknown) => fn(prisma);
        if (typeof prop !== 'string' || prop.startsWith('$') || prop === 'then') return undefined;
        return delegate(prop);
      },
    },
  );
  return prisma as PrismaService;
}

async function exportOf(userId: string): Promise<Record<string, Row[]>> {
  const svc = new DataExportService(store());
  const build = Reflect.get(svc, '_buildArchive') as (
    u: string,
    e: string,
  ) => Promise<{ buffer: Buffer }>;
  const { buffer } = await build.call(svc, userId, '00000000-0000-4000-8000-000000000041');
  return JSON.parse(buffer.toString('utf8'));
}

const SECTIONS = [
  'meal_plans',
  'coach_nudges',
  'message_drafts',
  'coach_client_notes',
  'coach_guidelines',
  'coach_messages',
];
const ids = (archive: Record<string, Row[]>, section: string) =>
  archive[section].map((r) => String(r.id)).sort();

describe('former coach export (B-DP-4-1, owner decision 4)', () => {
  it("leaves every row about a moved client out of the old coach's own export", async () => {
    const archive = await exportOf(A);
    for (const section of SECTIONS) {
      expect(JSON.stringify(archive[section])).not.toContain(C);
    }
  });

  it("keeps the old coach's rows about a current client and about no client", async () => {
    const archive = await exportOf(A);
    expect(ids(archive, 'meal_plans')).toEqual(['mp-d', 'mp-template']);
    expect(ids(archive, 'coach_nudges')).toEqual(['cn-d']);
    expect(ids(archive, 'message_drafts')).toEqual(['md-d']);
    expect(ids(archive, 'coach_guidelines')).toEqual(['cg-d']);
    expect(ids(archive, 'coach_messages')).toEqual(['m-a-d']);
  });

  it("keeps the moved client's own history with the old coach in their own export", async () => {
    const archive = await exportOf(C);
    expect(ids(archive, 'meal_plans')).toEqual(['mp-c']);
    expect(ids(archive, 'coach_nudges')).toEqual(['cn-c']);
    expect(ids(archive, 'coach_guidelines')).toEqual(['cg-c']);
    expect(ids(archive, 'coach_messages')).toEqual(['m-a-c', 'm-c-a']);
    const own = archive.coach_messages.find((m) => m.id === 'm-c-a');
    expect(own).toMatchObject({ body: 'C to A' });
  });

  // Owner C-3: coach-side rows stay out of the client's export. A draft is
  // the coach's unsent reply, never seen by the client.
  it("leaves a coach's unsent draft out of a client's own export, former or current coach", async () => {
    for (const [client, draft, sent] of [
      [C, 'C draft', 'm-c-a'],
      [D, 'D draft', 'm-a-d'],
    ]) {
      const archive = await exportOf(client);
      expect(archive.message_drafts).toEqual([]);
      expect(JSON.stringify(archive)).not.toContain(draft);
      expect(ids(archive, 'coach_messages')).toContain(sent);
    }
  });

  // OWNER-LIST-COACH, owner's word #CABO-E55: a coach's private notes are in that coach's own download.
  it("gives a coach their own private notes on the clients they coach now, never another coach's", async () => {
    const notes = (await exportOf(A)).coach_client_notes;
    expect(notes.map((n) => [n.id, n.client_id, n.body, n.agreed])).toEqual([
      ['n-d', D, 'D private note', true],
    ]);
    expect((await exportOf(B)).coach_client_notes).toEqual([]);
  });

  it("holds no word of a coach's private note in the client's own export, former or current coach", async () => {
    for (const client of [C, D]) {
      const archive = await exportOf(client);
      expect(archive.coach_client_notes).toEqual([]);
      expect(JSON.stringify(archive)).not.toMatch(/private note|Other coach on D/);
    }
  });
});

describe("former coach's invite codes (B-938-2)", () => {
  it("keeps the codes but drops a moved client's id, acceptance date and email", async () => {
    const codes = (await exportOf(A)).invite_codes;
    expect(JSON.stringify(codes)).not.toMatch(/client-moved|c@x/);
    expect(codes.map((r) => r.id).sort()).toEqual(['ic-c', 'ic-d', 'ic-open']);
    expect(codes.find((r) => r.id === 'ic-c')).toMatchObject({ accepted_at: null });
    expect(codes.find((r) => r.id === 'ic-d')).toMatchObject({ accepted_by_user_id: D });
    expect(codes.find((r) => r.id === 'ic-open')).toMatchObject({ intended_email: 'new@x' });
  });
});

describe('archive built before a client moved (B-938-1)', () => {
  const T0 = new Date(Date.now() - 60_000);
  const archive = (id: string, user_id: string): Row => ({
    id,
    user_id,
    status: 'READY',
    file_url: `mem://${id}`,
    created_at: T0,
    completed_at: T0,
    expires_at: new Date(Date.now() + 86_400_000),
    file_size_bytes: 2,
  });
  let rows: Record<string, Row[]>;
  let removed: string[];
  const service = () => {
    const svc = new DataExportService(store(rows));
    // jest stubs jose; a token here is simply "<user>|<export>".
    Object.assign(svc as object, {
      store: {
        kind: 'local',
        owns: (url: string | null, id: string) => url === `mem://${id}`,
        stat: async () => ({ size: 2 }),
        read: async () => ({ size: 2, chunks: [Buffer.from('{}')] }),
        remove: async (id: string) => void removed.push(id),
      },
      _mintDownloadToken: async (sub: string, eid: string) => ({ token: `${sub}|${eid}` }),
      _verifyDownloadToken: async (t: string) => ({ sub: t.split('|')[0], eid: t.split('|')[1] }),
    });
    return svc;
  };
  const move = () =>
    (rows.teamAuditEvent = [
      {
        id: 'ev',
        event_kind: 'client_reassigned',
        occurred_at: new Date(),
        head_coach_id: A,
        metadata: { from_coach_id: A, to_coach_id: B },
      },
    ]);

  beforeEach(() => {
    rows = { dataExportRequest: [archive('ex-a', A), archive('ex-c', C)] };
    removed = [];
  });

  it("refuses the old coach's link from before the move and a new one, and deletes the archive", async () => {
    const svc = service();
    const before = await svc.createDownloadLink(A);
    move();
    await expect(svc.openDownload(before.token)).rejects.toMatchObject({ status: 410 });
    expect(removed).toEqual(['ex-a']);
    expect(rows.dataExportRequest[0]).toMatchObject({ status: 'EXPIRED', file_url: null });
    rows.dataExportRequest[0] = archive('ex-a', A);
    await expect(svc.createDownloadLink(A)).rejects.toMatchObject({ status: 410 });
  });

  it('stops offering the download in status and lets the coach request a fresh export', async () => {
    move();
    const status = await service().getLatestStatus(A);
    expect(status).toMatchObject({ status: 'EXPIRED', download_available: false });
    expect(status.download_token).toBeNull();
    rows.dataExportRequest[0] = archive('ex-a', A);
    const svc = service();
    Reflect.set(svc, '_runExport', async () => undefined);
    await expect(svc.requestExport(A)).resolves.toMatchObject({ id: 'dataExportRequest-new' });
  });

  it("does the same after a delegation ends, and leaves the moved client's own archive alone", async () => {
    rows.subCoachAssignment = [{ id: 'sa', sub_coach_id: A, unassigned_at: new Date() }];
    await expect(service().createDownloadLink(A)).rejects.toMatchObject({ status: 410 });
    move();
    await expect(service().createDownloadLink(C)).resolves.toMatchObject({ file_size_bytes: 2 });
  });

  // F-938 B1: head coach H delegated C to sub-coach S, then moves C to team
  // coach X with the real writer. The move leaves the delegation open, but S
  // loses C at once, so S's archive from before the move is never served.
  it("retires a sub-coach's archive when the head coach moves a delegated client on", async () => {
    const [H, S, X] = ['coach-head', 'coach-sub', 'coach-x'];
    rows = {
      user: [
        { id: H, role: 'coach', coach_id: null, deleted_at: null },
        { id: S, role: 'coach', coach_id: H, deleted_at: null },
        { id: X, role: 'coach', coach_id: H, deleted_at: null },
        { id: C, role: 'student', coach_id: H, deleted_at: null, name: 'Client' },
      ],
      teamSubCoachAssignment: [
        { id: 'seat-s', head_coach_id: H, sub_coach_id: S, archived_at: null },
        { id: 'seat-x', head_coach_id: H, sub_coach_id: X, archived_at: null },
      ],
      subCoachAssignment: [
        {
          id: 'del',
          head_coach_id: H,
          sub_coach_id: S,
          client_id: C,
          assigned_at: new Date(T0.getTime() - 60_000),
          unassigned_at: null,
        },
      ],
      teamAuditEvent: [],
      coachMessage: [{ id: 'm-s-c', sender_id: S, coach_id: H, client_id: C, body: 'S to C' }],
      dataExportRequest: [archive('ex-s', S)],
    };
    const svc = service();
    const build = (Reflect.get(svc, '_buildArchive') as (u: string, e: string) => Promise<{ buffer: Buffer }>).bind(svc);
    const sections = async () =>
      JSON.parse((await build(S, '00000000-0000-4000-8000-000000000042')).buffer.toString('utf8'));
    expect(ids(await sections(), 'coach_messages')).toEqual(['m-s-c']);
    const before = await svc.createDownloadLink(S);

    const team = { refreshCounters: async () => undefined } as Partial<TeamService> as TeamService;
    await new SubCoachesService(store(rows), team).reassignClient(H, X, { clientId: C });
    expect(rows.subCoachAssignment[0]).toMatchObject({ unassigned_at: null });

    await expect(svc.openDownload(before.token)).rejects.toMatchObject({ status: 410 });
    expect(removed).toEqual(['ex-s']);
    rows.dataExportRequest[0] = archive('ex-s', S);
    await expect(service().createDownloadLink(S)).rejects.toMatchObject({ status: 410 });
    rows.dataExportRequest[0] = archive('ex-s', S);
    const status = await service().getLatestStatus(S);
    expect(status).toMatchObject({ status: 'EXPIRED', download_available: false });
    expect(status.download_token).toBeNull();
    rows.dataExportRequest[0] = archive('ex-s', S);
    Reflect.set(svc, '_runExport', async () => undefined);
    await expect(svc.requestExport(S)).resolves.toMatchObject({ status: 'PENDING' });
    expect(JSON.stringify(await sections())).not.toContain(C);
  });
});
