import { Role } from '@prisma/client';
import { cleanNames, nameGroup, parseArgs, runCli } from '../scripts/clear-address-names';

// NAME-CLEANUP-BE (#ALM-E141, PLAN 7932682732 on PR 1325): names saved before NAME-SOURCE-BE that are the
// person's own email address become ''. A one-off an operator runs; the default only counts.
//
// Pinned here: only a name equal to the account's own address changes (any case, spaces trimmed); another
// address and the first part are counted and kept; deleted accounts and the system coach are left out; coach
// accounts keep their name and are counted apart (DECISION 7935009519); a real run needs --apply and the
// count the owner agreed to; no output line holds a name, an address or an id.

const OLD = new Date('2026-11-01T00:00:00Z');
const LIVE = '2026-12-28T00:00:00Z'; // when PR 1325 went live, in these tests
const account = (id: string, name: string, email: string, more: object = {}) => ({
  id,
  name,
  email,
  phone: '555',
  role: 'student',
  created_at: OLD,
  deleted_at: null as Date | null,
  contract_templates: [] as { id: string }[],
  ...more,
});
const seed = () => [
  account('id-01', 'jo.smith@example.test', 'jo.smith@example.test'),
  account('id-02', 'Jo.Smith@Example.TEST', 'jo.smith2@example.test'),
  account('id-03', 'ANA@example.test', 'ana@example.test'),
  account('id-04', '  kim@example.test ', 'kim@example.test'),
  account('id-05', 'sam', 'sam@example.test'),
  account('id-06', 'Sam Carter', 'sam.carter@example.test'),
  account('id-07', '', 'nobody@example.test', { created_at: new Date('2026-12-29T00:00:00Z') }),
  account('id-08', 'gone@example.test', 'gone@example.test', { deleted_at: OLD }),
  account('id-09', 'system@example.test', 'system@example.test', {
    role: 'coach',
    contract_templates: [{ id: 'waiver' }],
  }),
  account('id-10', 'lee@example.test', 'lee@example.test'),
];
type Row = ReturnType<typeof account>;

function database(rows: Row[], hooks: { failOn?: number; beforeWrite?: () => void } = {}) {
  let batches = 0;
  const prisma: any = {
    user: {
      findMany: jest.fn(async ({ where, take }: any) =>
        [...rows]
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .filter((r) => !where?.id?.gt || r.id > where.id.gt)
          .slice(0, take)
          .map((r) => ({ ...r })),
      ),
      updateMany: jest.fn((args: any) => ({ args })),
    },
    // One batch is one transaction: a failed batch changes nothing.
    $transaction: jest.fn(async (ops: any[]) => {
      batches += 1;
      hooks.beforeWrite?.();
      if (batches === hooks.failOn) {
        throw Object.assign(new Error('row jo.smith@example.test'), { code: 'P2034' });
      }
      return ops.map(({ args }) => {
        const row: any = rows.find((r: any) =>
          Object.entries(args.where).every(([k, v]) => r[k] === v),
        );
        if (row) Object.assign(row, args.data);
        return { count: row ? 1 : 0 };
      });
    }),
    $disconnect: jest.fn(async () => undefined),
  };
  return prisma;
}
const names = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r.name]));
const COUNTS = {
  members: 8, // the ten accounts, less the deleted one and the system coach
  would_change: 4,
  other_address: 1,
  first_part_only: 1,
  no_name_now: 1,
  left_out: 2,
};

describe('NAME-CLEANUP-BE: the rule', () => {
  it.each([
    ['jo@example.test', 'jo@example.test', 'own_address'],
    ['Jo@Example.TEST', 'jo@example.test', 'own_address'],
    ['  jo@example.test ', 'jo@example.test', 'own_address'],
    [' JO@LOCALHOST ', 'jo@localhost', 'own_address'],
    ['jo@example.org', 'jo@example.test', 'other_address'],
    ['Jo (jo@example.test)', 'jo@example.test', 'other_address'],
    ['jo', 'jo@example.test', 'first_part'],
    ['Jo', 'jo@example.test', 'other'],
    ['Jo Smith', 'jo@example.test', 'other'],
    ['Jo @ TGP', 'jo@example.test', 'other'],
    ['', 'jo@example.test', 'no_name'],
    ['   ', 'jo@example.test', 'no_name'],
  ])('%j for the account %j: %s', (name, email, group) => {
    expect(nameGroup(name, email)).toBe(group);
  });
});

describe('NAME-CLEANUP-BE: the dry run', () => {
  it('is the default, counts each group and writes nothing', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await cleanNames(prisma, parseArgs([]));
    expect(result).toMatchObject({ mode: 'clear', applied: false, changed: 0, ...COUNTS });
    expect(rows).toEqual(seed());
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('counts every account when they span many pages', async () => {
    const rows = Array.from({ length: 1203 }, (_, i) =>
      account(`id-${10000 + i}`, `p${i}@example.test`, `p${i}@example.test`),
    );
    const result = await cleanNames(database(rows), { mode: 'clear', apply: false });
    expect(result).toMatchObject({ members: 1203, would_change: 1203 });
  });
});

describe('NAME-CLEANUP-BE: a real run', () => {
  const apply = { mode: 'clear' as const, apply: true, max: 4 };

  it('empties only the names that are the own address, and no other column', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await cleanNames(prisma, apply);
    expect(result).toMatchObject({ applied: true, changed: 4, stopped: null, ...COUNTS });
    const cleared = ['id-01', 'id-03', 'id-04', 'id-10'];
    expect(rows).toEqual(seed().map((r) => (cleared.includes(r.id) ? { ...r, name: '' } : r)));
    for (const [args] of prisma.user.updateMany.mock.calls) expect(args.data).toEqual({ name: '' });
  });

  it('is safe to run twice', async () => {
    const rows = seed();
    await cleanNames(database(rows), apply);
    const after = names(rows);
    const again = await cleanNames(database(rows), apply);
    expect(again).toMatchObject({ would_change: 0, changed: 0, no_name_now: 5, stopped: null });
    expect(names(rows)).toEqual(after);
  });

  it('refuses, and writes nothing, when more names match than the owner agreed to', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await cleanNames(prisma, { ...apply, max: 3 });
    expect(result).toMatchObject({ applied: false, changed: 0, stopped: 'over_max' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stops at the first failed batch and says how many were changed', async () => {
    const rows = seed();
    const prisma = database(rows, { failOn: 2 });
    const result = await cleanNames(prisma, { ...apply, batchSize: 1 });
    expect(result).toMatchObject({ would_change: 4, changed: 1 });
    expect(String(result.stopped)).toContain('P2034');
    expect(JSON.stringify(result)).not.toContain('@');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(names(rows)).toMatchObject({
      'id-01': '',
      'id-04': '  kim@example.test ',
      'id-10': 'lee@example.test',
    });
  });

  it.each([
    ['whose address changed', { email: 'jo.new@example.test' }],
    ['who deleted the account', { deleted_at: OLD }],
  ])('keeps the name of a person %s between the read and the write', async (_label, change) => {
    const rows = seed();
    const meanwhile = () => Object.assign(rows[0], change);
    const result = await cleanNames(database(rows, { beforeWrite: meanwhile }), apply);
    expect(rows[0]).toEqual({ ...seed()[0], ...change });
    expect(result).toMatchObject({ changed: 3, changed_meanwhile: 1 });
  });

  it('keeps a name the person typed between the read and the write', async () => {
    const rows = seed();
    const typed = () => Object.assign(rows[0], { name: 'Jo Smith' });
    const result = await cleanNames(database(rows, { beforeWrite: typed }), apply);
    expect(rows[0].name).toBe('Jo Smith');
    expect(result).toMatchObject({ changed: 3, changed_meanwhile: 1 });
  });
});

describe('NAME-CLEANUP-BE: the undo', () => {
  const undo = { mode: 'undo' as const, createdBefore: new Date(LIVE) };

  it('puts the own address back on emptied accounts, never on a newer account with no name', async () => {
    const rows = seed();
    await cleanNames(database(rows), { mode: 'clear', apply: true, max: 4 });
    rows[2].name = 'Ana Typed';
    const counted = await cleanNames(database(rows), { ...undo, apply: false });
    expect(counted).toMatchObject({ mode: 'undo', applied: false, would_change: 3, changed: 0 });
    await cleanNames(database(rows), { ...undo, apply: true, max: 3 });
    expect(names(rows)).toMatchObject({
      'id-01': 'jo.smith@example.test',
      'id-03': 'Ana Typed',
      'id-04': 'kim@example.test',
      'id-07': '',
      'id-10': 'lee@example.test',
    });
  });
});

describe('NAME-CLEANUP-BE: the undo names only what a real run writes', () => {
  it.each([' ', '   ', '\t'])(
    'a member whose name is %j was never emptied and stays',
    async (name) => {
      const rows = [
        account('id-01', name, 'ana@example.test'),
        account('id-02', '', 'kim@example.test'),
      ];
      const undo = { mode: 'undo' as const, createdBefore: new Date(LIVE), apply: true, max: 2 };
      const result = await cleanNames(database(rows), undo);
      expect(result).toMatchObject({ no_name_now: 2, would_change: 1, changed: 1 });
      expect(names(rows)).toEqual({ 'id-01': name, 'id-02': 'kim@example.test' });
    },
  );
});

// coach-selling.ts COACHING_COACH (#183-S1) sells only for a coach who has a name: an emptied one would hide
// that coach's plans from every client.
describe('NAME-CLEANUP-BE: only members change, coach accounts keep their name', () => {
  const lou = (role: string, name = 'lou@example.test', more: object = {}) =>
    account('id-11', name, 'lou@example.test', { role, ...more });
  const apply = { mode: 'clear' as const, apply: true, max: 5 };

  it.each(Object.values(Role).filter((role) => role !== 'student'))(
    'an account with the role %s is left alone and counted apart',
    async (role) => {
      const rows = [...seed(), lou(role)];
      const prisma = database(rows);
      const counted = await cleanNames(prisma, { mode: 'clear', apply: false });
      expect(counted).toMatchObject({ ...COUNTS, coaches_own_address: 1 });
      const result = await cleanNames(prisma, apply);
      expect(result).toMatchObject({ changed: 4, changed_meanwhile: 0, coaches_own_address: 1 });
      expect(rows[10]).toEqual(lou(role));
      for (const [args] of prisma.user.updateMany.mock.calls)
        expect(args.where.id).not.toBe('id-11');
    },
  );

  it('a member with the same name and address is still cleaned', async () => {
    const rows = [...seed(), lou('student')];
    const result = await cleanNames(database(rows), apply);
    expect(result).toMatchObject({ would_change: 5, changed: 5, coaches_own_address: 0 });
    expect(rows[10].name).toBe('');
  });

  it.each([
    ['a real name', 'Lou Hart', {}, 2],
    ['another address', 'lou@example.org', {}, 2],
    ['the first part of the address', 'lou', {}, 2],
    ['no name', '', {}, 2],
    ['the own address, but the account is deleted', 'lou@example.test', { deleted_at: OLD }, 3],
  ])('a coach with %s adds to no count of names', async (_label, name, more, left_out) => {
    const rows = [...seed(), lou('coach', name, more)];
    const result = await cleanNames(database(rows), { mode: 'clear', apply: false });
    expect(result).toMatchObject({ ...COUNTS, left_out, coaches_own_address: 0 });
  });

  it('a member who becomes a coach between the read and the write keeps the name', async () => {
    const rows = seed();
    const promoted = () => Object.assign(rows[0], { role: 'coach' });
    const result = await cleanNames(database(rows, { beforeWrite: promoted }), apply);
    expect(rows[0].name).toBe('jo.smith@example.test');
    expect(result).toMatchObject({ changed: 3, changed_meanwhile: 1 });
  });

  it('the undo leaves a coach with no name alone, also one who becomes a coach during it', async () => {
    const rows = seed().map((r) => ({ ...r, name: r.id === 'id-10' ? '' : 'Real Name' }));
    rows.push(lou('coach', ''));
    const undo = { mode: 'undo' as const, createdBefore: new Date(LIVE) };
    const counted = await cleanNames(database(rows), { ...undo, apply: false });
    expect(counted.would_change).toBe(1);
    const promoted = () => Object.assign(rows[9], { role: 'coach' });
    const prisma = database(rows, { beforeWrite: promoted });
    const result = await cleanNames(prisma, { ...undo, apply: true, max: 5 });
    expect(result).toMatchObject({ changed: 0, changed_meanwhile: 1 });
    expect(names(rows)).toMatchObject({ 'id-10': '', 'id-11': '' });
  });
});

describe('NAME-CLEANUP-BE: the command line', () => {
  it.each([
    [['--apply']],
    [['--apply', '--max=']],
    [['--apply', '--max=-1']],
    [['--aply']],
    [['--limit=4']],
    [['--aply', '--max=4']],
    [['--apply=yes', '--max=4']],
    [['--undo']],
    [['--undo', '--created-before=soon']],
    [['--undo', '--apply', `--created-before=${LIVE}`]],
    [['--created-before=2026-12-28T00:00:00Z']],
    [['--undo', '--created-before=2999-01-01T00:00:00Z']],
    [['--undo', '--created-before=2026-02-31T00:00:00Z']],
    [['--undo', '--created-before=2026-04-31T00:00Z']],
    [['--undo', '--created-before=2026-03-01T24:00:00Z']],
  ])('%j is refused before any connection', async (argv) => {
    const open = jest.fn();
    const lines: string[] = [];
    expect(await runCli(argv, open, (l) => lines.push(l))).toBe(1);
    expect(open).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/^\[clear-address-names\] refused/);
  });

  it('the undo takes a time up to now and none later', () => {
    const clock = jest.spyOn(Date, 'now');
    const at = (before: string, now: string) => {
      clock.mockReturnValue(Date.parse(now));
      return parseArgs(['--undo', `--created-before=${before}`]).createdBefore;
    };
    expect(at(LIVE, LIVE)).toEqual(new Date(LIVE));
    expect(at('2026-12-28T00:00Z', '2026-12-29T00:00:00Z')).toEqual(new Date(LIVE));
    expect(() => at(LIVE, '2026-12-27T23:59:59Z')).toThrow('--created-before');
    clock.mockRestore();
  });

  it.each([
    ['the dry run', [], {}, 0],
    ['a real run', ['--apply', '--max=4'], {}, 0],
    ['a real run that fails', ['--apply', '--max=4'], { failOn: 1 }, 1],
    ['a real run over the agreed count', ['--apply', '--max=1'], {}, 1],
  ])('%s prints two lines of counts, no name, address or id', async (_label, argv, hooks, code) => {
    const rows = [
      ...seed(),
      account('id-11', 'lou@example.test', 'lou@example.test', { role: 'coach' }),
    ];
    const prisma = database(rows, hooks);
    const lines: string[] = [];
    expect(
      await runCli(
        argv,
        () => prisma,
        (l) => lines.push(l),
      ),
    ).toBe(code);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[clear-address-names\] \{.*"members":8,"would_change":4/);
    expect(lines[0]).not.toContain('coaches');
    expect(lines[1]).toBe('[clear-address-names] {"coaches_own_address":1}');
    expect(lines.join('\n')).not.toMatch(/@|id-\d|smith|carter|\bsam\b|lou/i);
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it('a read that fails changes nothing and prints no database text', async () => {
    const prisma = database(seed());
    prisma.user.findMany.mockRejectedValue(new Error('row jo.smith@example.test'));
    const lines: string[] = [];
    expect(
      await runCli(
        [],
        () => prisma,
        (l) => lines.push(l),
      ),
    ).toBe(1);
    expect(lines.join('\n')).toMatch(/changed=0/);
    expect(lines.join('\n')).not.toContain('@');
  });
});
