import { join } from 'path';

// NAME-CLEANUP-BE (#ALM-E141, PLAN 7932682732 on PR 1325): names saved before NAME-SOURCE-BE that are the
// person's own email address become ''. A one-off an operator runs; the default only counts.
//
// Pinned here: only a name equal to the account's own address changes (any case, spaces trimmed); another
// address and the first part are counted and kept; deleted accounts and the system coach are left out; a real
// run needs --apply and the count the owner agreed to; no output line holds a name, an address or an id.

type Options = { mode: 'clear' | 'undo'; apply: boolean; max?: number; createdBefore?: Date };
type Result = Record<string, unknown>;
type Script = {
  nameGroup(name: string, email: string): string;
  parseArgs(argv: string[]): Options;
  cleanNames(prisma: unknown, options: Options & { batchSize?: number }): Promise<Result>;
  runCli(argv: string[], open: () => unknown, print: (line: string) => void): Promise<number>;
};
const script = (): Script =>
  jest.requireActual<Script>(join(__dirname, '..', 'scripts', 'clear-address-names'));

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
    contract_templates: [{ id: 'waiver' }],
  }),
  account('id-10', 'lee@example.test', 'lee@example.test', { role: 'coach' }),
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
    expect(script().nameGroup(name, email)).toBe(group);
  });
});

describe('NAME-CLEANUP-BE: the dry run', () => {
  it('is the default, counts each group and writes nothing', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await script().cleanNames(prisma, script().parseArgs([]));
    expect(result).toMatchObject({ mode: 'clear', applied: false, changed: 0, ...COUNTS });
    expect(rows).toEqual(seed());
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('counts every account when they span many pages', async () => {
    const rows = Array.from({ length: 1203 }, (_, i) =>
      account(`id-${10000 + i}`, `p${i}@example.test`, `p${i}@example.test`),
    );
    const result = await script().cleanNames(database(rows), { mode: 'clear', apply: false });
    expect(result.would_change).toBe(1203);
  });
});

describe('NAME-CLEANUP-BE: a real run', () => {
  const apply = { mode: 'clear' as const, apply: true, max: 4 };

  it('empties only the names that are the own address, and no other column', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await script().cleanNames(prisma, apply);
    expect(result).toMatchObject({ applied: true, changed: 4, stopped: null, ...COUNTS });
    const cleared = ['id-01', 'id-03', 'id-04', 'id-10'];
    expect(rows).toEqual(seed().map((r) => (cleared.includes(r.id) ? { ...r, name: '' } : r)));
    for (const [args] of prisma.user.updateMany.mock.calls) expect(args.data).toEqual({ name: '' });
  });

  it('is safe to run twice', async () => {
    const rows = seed();
    await script().cleanNames(database(rows), apply);
    const after = names(rows);
    const again = await script().cleanNames(database(rows), apply);
    expect(again).toMatchObject({ would_change: 0, changed: 0, no_name_now: 5, stopped: null });
    expect(names(rows)).toEqual(after);
  });

  it('refuses, and writes nothing, when more names match than the owner agreed to', async () => {
    const rows = seed();
    const prisma = database(rows);
    const result = await script().cleanNames(prisma, { ...apply, max: 3 });
    expect(result).toMatchObject({ applied: false, changed: 0, stopped: 'over_max' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stops at the first failed batch and says how many were changed', async () => {
    const rows = seed();
    const prisma = database(rows, { failOn: 2 });
    const result = await script().cleanNames(prisma, { ...apply, batchSize: 2 });
    expect(result).toMatchObject({ would_change: 4, changed: 2 });
    expect(String(result.stopped)).toContain('P2034');
    expect(JSON.stringify(result)).not.toContain('@');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(names(rows)).toMatchObject({ 'id-01': '', 'id-03': '', 'id-10': 'lee@example.test' });
  });

  it('keeps a name the person typed between the read and the write', async () => {
    const rows = seed();
    const typed = () => Object.assign(rows[0], { name: 'Jo Smith' });
    const result = await script().cleanNames(database(rows, { beforeWrite: typed }), apply);
    expect(rows[0].name).toBe('Jo Smith');
    expect(result).toMatchObject({ changed: 3, changed_meanwhile: 1 });
  });
});

describe('NAME-CLEANUP-BE: the undo', () => {
  const undo = { mode: 'undo' as const, createdBefore: new Date(LIVE) };

  it('puts the own address back on emptied accounts, never on a newer account with no name', async () => {
    const rows = seed();
    await script().cleanNames(database(rows), { mode: 'clear', apply: true, max: 4 });
    rows[2].name = 'Ana Typed';
    const counted = await script().cleanNames(database(rows), { ...undo, apply: false });
    expect(counted).toMatchObject({ mode: 'undo', applied: false, would_change: 3, changed: 0 });
    await script().cleanNames(database(rows), { ...undo, apply: true, max: 3 });
    expect(names(rows)).toMatchObject({
      'id-01': 'jo.smith@example.test',
      'id-03': 'Ana Typed',
      'id-04': 'kim@example.test',
      'id-07': '',
      'id-10': 'lee@example.test',
    });
  });
});

describe('NAME-CLEANUP-BE: the command line', () => {
  it.each([
    [['--apply']],
    [['--apply', '--max=']],
    [['--apply', '--max=-1']],
    [['--aply', '--max=4']],
    [['--undo']],
    [['--undo', '--created-before=soon']],
    [['--undo', '--apply', `--created-before=${LIVE}`]],
    [['--created-before=2026-12-28T00:00:00Z']],
  ])('%j is refused before any connection', async (argv) => {
    const open = jest.fn();
    const lines: string[] = [];
    expect(await script().runCli(argv, open, (l) => lines.push(l))).toBe(1);
    expect(open).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/^\[clear-address-names\] refused/);
  });

  it.each([
    ['the dry run', [], {}, 0],
    ['a real run', ['--apply', '--max=4'], {}, 0],
    ['a real run that fails', ['--apply', '--max=4'], { failOn: 1 }, 1],
    ['a real run over the agreed count', ['--apply', '--max=1'], {}, 1],
  ])('%s prints one line of counts, no name, address or id', async (_label, argv, hooks, code) => {
    const rows = seed();
    const prisma = database(rows, hooks);
    const lines: string[] = [];
    expect(
      await script().runCli(
        argv,
        () => prisma,
        (l) => lines.push(l),
      ),
    ).toBe(code);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[clear-address-names\] \{.*"would_change":4/);
    expect(lines[0]).not.toMatch(/@|id-\d|smith|carter|\bsam\b/i);
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it('a read that fails changes nothing and prints no database text', async () => {
    const prisma = database(seed());
    prisma.user.findMany.mockRejectedValue(new Error('row jo.smith@example.test'));
    const lines: string[] = [];
    expect(
      await script().runCli(
        [],
        () => prisma,
        (l) => lines.push(l),
      ),
    ).toBe(1);
    expect(lines.join('\n')).toMatch(/changed=0/);
    expect(lines.join('\n')).not.toContain('@');
  });
});
