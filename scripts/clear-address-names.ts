/**
 * scripts/clear-address-names.ts (NAME-CLEANUP-BE)
 *
 * Before NAME-SOURCE-BE (PR 1325) a Google or Apple sign-up without a name saved the person's own email
 * address as User.name, which other people read. This one-off empties those names: '' is what PR 1325
 * saves for a person with no name.
 *
 * Changed: a name equal to the account's own address (any letter case, spaces trimmed). Counted and kept:
 * a name that holds another address, and a name equal to only the part before the at sign (it can be a
 * real name). Left out: deleted accounts and the system coach.
 *
 * Only members change. A coach, an owner or an assistant coach keeps the name, also in the undo: a coach
 * with no name cannot sell (COACHING_COACH in src/packages/coach-selling.ts, #183-S1; DECISION 7935009519).
 * The ones whose name is their own address are counted on a line of their own: they still need a real name.
 *
 * Counts by default and writes nothing. A real run needs --apply and --max, the count the owner agreed to.
 * It prints two lines of counts, never a name, an address or an id. Safe to run twice.
 *
 *   clear-address-names [--apply --max=N]
 *   clear-address-names --undo --created-before=<UTC time> [--apply --max=N]
 *
 * No copy of the old names is kept: the address is still in the account's own email column. The undo puts
 * it back on accounts whose name is exactly '', what a real run writes, made before the release that
 * carried PR 1325 started; later ones may be empty on purpose.
 *
 * Nothing runs this on a merge, a deploy or a boot. In production only .github/workflows/name-cleanup.yml
 * runs it, and the owner approves each run.
 */
import { PrismaClient } from '@prisma/client';
import { describeFailure } from '../src/observability/log-pii';

const TAG = '[clear-address-names]';
const PAGE = 500;
/** The one role that is not a coach: an allow list, so any other role, a later one too, is left alone. */
const MEMBER = 'student';
/** The same test as PR 1325: no spaces, an at sign, a dot in the part after it. */
const ADDRESS = /[^\s@]@[^\s@]+\.[^\s@]/;

export type NameGroup = 'own_address' | 'other_address' | 'first_part' | 'no_name' | 'other';

export function nameGroup(name: string, email: string): NameGroup {
  const n = name.trim();
  const e = email.trim();
  const at = e.indexOf('@');
  if (!n) return 'no_name';
  if (at > 0 && n.toLowerCase() === e.toLowerCase()) return 'own_address';
  if (ADDRESS.test(n)) return 'other_address';
  return at > 0 && n === e.slice(0, at) ? 'first_part' : 'other';
}

export interface CleanupOptions {
  mode: 'clear' | 'undo';
  apply: boolean;
  /** A real run stops before its first write when more accounts than this match. */
  max?: number;
  /** Undo only: when the release that carried PR 1325 started. */
  createdBefore?: Date;
  batchSize?: number;
}

export interface CleanupResult {
  mode: 'clear' | 'undo';
  applied: boolean;
  /** Every member account read: the number the others are part of. */
  members: number;
  would_change: number;
  other_address: number;
  first_part_only: number;
  no_name_now: number;
  left_out: number;
  /** Coach, owner and assistant coach accounts whose name is their own address. They are never changed. */
  coaches_own_address: number;
  changed: number;
  /** The name, address or role changed between the read and the write, so the account was kept as it is. */
  changed_meanwhile: number;
  /** null when it finished, else why it stopped: 'over_max' or a log-safe error label. */
  stopped: string | null;
}

export async function cleanNames(
  prisma: Pick<PrismaClient, 'user' | '$transaction'>,
  opts: CleanupOptions,
): Promise<CleanupResult> {
  const result: CleanupResult = {
    mode: opts.mode,
    applied: false,
    members: 0,
    would_change: 0,
    other_address: 0,
    first_part_only: 0,
    no_name_now: 0,
    left_out: 0,
    coaches_own_address: 0,
    changed: 0,
    changed_meanwhile: 0,
    stopped: null,
  };
  const todo: Array<{ id: string; name: string; email: string }> = [];

  for (let after = ''; ; ) {
    const page = await prisma.user.findMany({
      where: after ? { id: { gt: after } } : {},
      orderBy: { id: 'asc' },
      take: PAGE,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        created_at: true,
        deleted_at: true,
        // The only system marker on an account (see NOT_SYSTEM_ACCOUNT in notifications/digest.service.ts).
        contract_templates: { where: { is_platform: true }, select: { id: true }, take: 1 },
      },
    });
    for (const { id, name, email, role, created_at, deleted_at, contract_templates } of page) {
      if (deleted_at || contract_templates.length > 0) {
        result.left_out += 1;
        continue;
      }
      const group = nameGroup(name, email);
      if (role !== MEMBER) {
        if (group === 'own_address') result.coaches_own_address += 1;
        continue;
      }
      result.members += 1;
      if (group === 'other_address') result.other_address += 1;
      if (group === 'first_part') result.first_part_only += 1;
      if (group === 'no_name') result.no_name_now += 1;
      const match =
        opts.mode === 'clear'
          ? group === 'own_address'
          : name === '' && !!opts.createdBefore && created_at < opts.createdBefore;
      if (match) todo.push({ id, name, email });
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  result.would_change = todo.length;
  if (!opts.apply) return result;
  if (opts.max === undefined || todo.length > opts.max) return { ...result, stopped: 'over_max' };

  result.applied = true;
  const size = Math.max(1, opts.batchSize ?? 100);
  for (let i = 0; i < todo.length; i += size) {
    const batch = todo.slice(i, i + size);
    try {
      // One transaction per batch: a batch that fails changes nothing. Each write names the values it read
      // and the member role, so a name typed since then, or a member who became a coach, is kept.
      const writes = await prisma.$transaction(
        batch.map(({ id, name, email }) =>
          prisma.user.updateMany({
            where: { id, name, email, role: MEMBER, deleted_at: null },
            data: { name: opts.mode === 'clear' ? '' : email },
          }),
        ),
      );
      const count = writes.reduce((sum, w) => sum + w.count, 0);
      result.changed += count;
      result.changed_meanwhile += batch.length - count;
    } catch (err) {
      return { ...result, stopped: describeFailure(err) };
    }
  }
  return result;
}

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/;

/** Throws on anything it does not know, so a mistyped flag never runs as something else. */
export function parseArgs(argv: string[]): CleanupOptions {
  const flags = new Map(argv.map((a) => [a.split('=')[0], a.slice(a.split('=')[0].length + 1)]));
  for (const [flag, value] of flags) {
    const known = flag === '--apply' || flag === '--undo' ? value === '' : value !== '';
    if (!known || !['--apply', '--undo', '--max', '--created-before'].includes(flag)) {
      throw new Error('unknown flag, or a value is missing');
    }
  }
  const [apply, undo] = [flags.has('--apply'), flags.has('--undo')];
  const max = flags.get('--max');
  const before = flags.get('--created-before');
  if (apply !== (max !== undefined)) throw new Error('--apply and --max go together');
  if (max !== undefined && !/^\d{1,7}$/.test(max)) throw new Error('--max must be a whole number');
  if (undo !== (before !== undefined)) throw new Error('--undo and --created-before go together');
  const createdBefore = before === undefined ? undefined : new Date(before);
  if (before !== undefined && (!UTC_TIME.test(before) || isNaN(Number(createdBefore)))) {
    throw new Error('--created-before must be a UTC time such as 2026-12-28T00:00:00Z');
  }
  // Date reads 2026-02-31 as 3 March, so the time has to read back the same.
  if (
    before &&
    createdBefore &&
    (!createdBefore.toISOString().startsWith(before.slice(0, -1)) ||
      Number(createdBefore) > Date.now())
  ) {
    throw new Error('--created-before must be a real time, not later than now');
  }
  return {
    mode: undo ? 'undo' : 'clear',
    apply,
    max: max === undefined ? undefined : Number(max),
    createdBefore,
  };
}

/** The exit code: 0 only when the run finished. */
export async function runCli(
  argv: string[],
  open: () => Pick<PrismaClient, 'user' | '$transaction' | '$disconnect'>,
  print: (line: string) => void,
): Promise<number> {
  let options: CleanupOptions;
  try {
    options = parseArgs(argv);
  } catch (err) {
    print(`${TAG} refused, nothing ran: ${err instanceof Error ? err.message : 'bad flags'}`);
    return 1;
  }
  const prisma = open();
  try {
    const result = await cleanNames(prisma, options);
    const { coaches_own_address, ...counts } = result;
    print(`${TAG} ${JSON.stringify(counts)}`);
    print(`${TAG} ${JSON.stringify({ coaches_own_address })}`);
    return result.stopped === null ? 0 : 1;
  } catch (err) {
    // Only the read throws: cleanNames answers a failed write itself.
    print(`${TAG} stopped before any change, changed=0 ${describeFailure(err)}`);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void runCli(
    process.argv.slice(2),
    () => new PrismaClient({ log: [] }),
    (line) => process.stdout.write(`${line}\n`),
  ).then((code) => {
    process.exitCode = code;
  });
}
