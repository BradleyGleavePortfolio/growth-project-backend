/**
 * LIST-LOAD-BE: what the button "Food List (operator)" does inside the live server with the list of packaged foods
 * (scripts/brand-foods/build.py makes it, the table brand_foods holds it). In production only
 * .github/workflows/food-list.yml runs it, and the owner approves each run (docs/food-list.md).
 *
 *   look <file>       reads only: how big the database is, what a load would add, and whether it fits
 *   load <file>       the same first; then it writes the list in small parts and rests between them. It stops by itself when
 *                     the database gets slow, or when <file> is gone. What is in stays in: the next load goes on there
 *   take-back         empties the table. No other table points at it, and a food a client logged keeps its own numbers
 *
 * The rows are checked and written as scripts/load-brand-foods.ts does it, but never held in memory together: the app runs
 * beside this. The address of the database comes from the server (DIRECT_URL, else DATABASE_URL). It is never printed, and
 * of an error of the database only its kind and code are.
 *
 * Exit codes: 0 done, 1 refused or failed, 2 not one of the three (no connection made).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { existsSync, readFileSync } from 'fs';
import { describeFailure } from '../../src/observability/log-pii';
import { BadRow, batchStatement, brandListBatches, CI_BYTES_PER_ROW } from '../load-brand-foods';

/** A reason to stop whose words are ours and may be printed. */
class Stop extends Error {
  written = 'nothing written';
}

/**
 * The disk the database's plan holds without more pay: 8 GB (supabase.com/docs/guides/platform/billing-on-supabase, Pro
 * plan, read 2026-12-30). It is filled to nine tenths at most here.
 */
export const PLAN_BYTES = 8_000_000_000;
/** While it writes, the database keeps a log of about so many times what the list takes (measured on the whole list). */
export const LOG_SHARE = 3;
const mb = (bytes: number) => `${Math.round(bytes / 1e6).toLocaleString('en-US')} MB`;
const count = (n: number) => n.toLocaleString('en-US');

/** The one plain line that says whether the list fits, and whether it does. */
export function fitOf(now: number, added: number): { fits: boolean; line: string } {
  const need = now + added * (1 + LOG_SHARE);
  const fits = need <= PLAN_BYTES * 0.9;
  const sizes = `the database has ${mb(now)} now and ${mb(now + added)} with the list, for a short time up to ${mb(need)}; the plan holds ${mb(PLAN_BYTES)}`;
  return {
    fits,
    line: fits ? `it fits the 8 GB of the Pro plan: ${sizes}` : `IT DOES NOT FIT: ${sizes}`,
  };
}

type Db = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;
interface Size {
  name: string;
  database: number;
  rows: number;
  table: number;
}
const sizeOf = async (db: Db): Promise<Size> =>
  (
    await db.$queryRaw<Size[]>`
      SELECT current_database() AS "name", pg_database_size(current_database())::float8 AS "database",
             (SELECT count(*) FROM "brand_foods")::float8 AS "rows",
             pg_total_relation_size('brand_foods')::float8 AS "table"`
  )[0];
/**
 * How long, in milliseconds, the database waits inside a load or a take-back. `asleep`: a run that says nothing for so
 * long, since its machine was put to sleep, is ended by the database, with nothing written. `lock`: a run that waits for
 * another one gives up after so long. It is the longer of the two, so the run after a sleeping one goes through by itself.
 */
export const WAITS = { asleep: 60_000, lock: 90_000 };
/**
 * LIST-LOAD-GENTLE-BE: how a load spares the database that the app reads beside it, in milliseconds. After each part it
 * rests, then looks up one food. A part that took longer than `write`, or a look that took longer than `read`, is slow: the
 * load waits `wait` and looks again, and stops when that happens `times` in a row. No answer in `silent` ends it too.
 */
export const PACE = {
  rest: 300,
  write: 3_000,
  read: 300,
  wait: 20_000,
  times: 5,
  silent: 120_000,
};
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** What `work` gives and how long it took; it stops the run when the database gives no answer at all. */
async function timed<T>(work: Promise<T>, silent: number): Promise<{ out: T; ms: number }> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const none = new Promise<never>((_, stop) => {
    timer = setTimeout(() => stop(new Error('no answer')), silent);
  });
  try {
    return { out: await Promise.race([work, none]), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
/** scripts/load-brand-foods.ts takes the same lock, so two loads never write at once. */
async function lock(tx: Db, waits: typeof WAITS): Promise<void> {
  await tx.$executeRaw`
    SELECT set_config('idle_in_transaction_session_timeout', ${String(waits.asleep)}, true),
           set_config('lock_timeout', ${String(waits.lock)}, true)`;
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('brand-table-be:brand-foods'))`;
  } catch (err) {
    // 55P03 is the database's code for a wait that took too long.
    if (!(err instanceof Error) || !err.message.includes('55P03')) throw err;
    throw new Stop('another run holds the list. Wait five minutes and look again');
  }
}

/** Reads the whole file before anything is written; says what it holds and gives its keys. */
async function checked(gz: Buffer, say: (line: string) => void): Promise<string[]> {
  const keys: string[] = [];
  let usda = 0;
  for await (const rows of brandListBatches(gz))
    for (const { source_key } of rows) {
      keys.push(source_key);
      if (source_key.startsWith('usda-branded:')) usda += 1;
    }
  say(
    `the file: ${count(keys.length)} foods, all checked (USDA ${count(usda)}, Open Food Facts ${count(keys.length - usda)})`,
  );
  return keys;
}

/** What a load would do; stops when it does not fit. */
async function look(db: Db, keys: string[], say: (line: string) => void): Promise<void> {
  const size = await sizeOf(db);
  say(
    `the database "${size.name}": ${count(size.rows)} foods of the list in it (${mb(size.table)})`,
  );
  let there = 0;
  for (let i = 0; i < keys.length; i += 10_000)
    there += (
      await db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM "brand_foods" WHERE "source_key" = ANY(${keys.slice(i, i + 10_000)}::text[])`
    )[0].n;
  const fresh = keys.length - there;
  say(`${count(fresh)} foods are new, ${count(there)} are there already`);
  const { fits, line } = fitOf(size.database, fresh * CI_BYTES_PER_ROW);
  if (!fits) throw new Stop(line);
  say(line);
}

async function load(
  db: PrismaClient,
  gz: Buffer,
  file: string,
  total: number,
  say: (line: string) => void,
  waits: typeof WAITS,
  pace: typeof PACE,
) {
  const n = { inserted: 0, updated: 0, read: 0 };
  let slow = 0;
  /** A food of the part before this one. */
  let last = '';
  const find = (on: Db, key: string) =>
    on.$queryRaw<unknown[]>`SELECT 1 FROM "brand_foods" WHERE "source_key" = ${key}`;
  /** One look-up of a food that this load has just written: is it slow? */
  const isSlow = async (key: string) => {
    const { out, ms } = await timed(find(db, key), pace.silent);
    if (out.length === 0) throw new Stop('the list was taken out while it was loaded');
    return ms > pace.read;
  };
  const rest = async (key: string, wrote: number) => {
    await pause(pace.rest);
    if (!(await isSlow(key)) && wrote <= pace.write) {
      slow = 0;
      return;
    }
    do {
      slow += 1;
      if (slow > pace.times)
        throw new Stop('the database is slow to answer now. Load again when it is quiet');
      say(
        `the database is slow to answer: the load waits (${slow} of ${pace.times} waits in a row)`,
      );
      await pause(pace.wait);
    } while (await isSlow(key));
  };
  try {
    for await (const rows of brandListBatches(gz)) {
      // The button on GitHub deletes the file when its run ends, however it ends.
      if (!existsSync(file)) throw new Stop('this run was called off');
      const { out: done, ms } = await timed(
        db.$transaction(
          async (tx) => {
            await lock(tx, waits);
            await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
            // Asked under the lock, so a take-back between two parts is always seen.
            if (last && (await find(tx, last)).length === 0)
              throw new Stop('the list was taken out while it was loaded');
            const [r] = await tx.$queryRaw<{ inserted: number; updated: number }[]>(
              batchStatement(rows),
            );
            return r;
          },
          { maxWait: 60_000, timeout: pace.silent },
        ),
        pace.silent,
      );
      n.inserted += done.inserted;
      n.updated += done.updated;
      n.read += rows.length;
      last = rows[0].source_key;
      // Said while it runs, so that the line to the server is never still for long.
      if (n.read % 50_000 === 0) say(`${count(n.read)} of ${count(total)} so far`);
      if (done.inserted + done.updated > 0) await rest(rows[0].source_key, ms);
    }
  } catch (err) {
    if (err instanceof Stop && n.read > 0)
      err.written = `${count(n.read)} of ${count(total)} foods are in and stay in, and the same load goes on there`;
    throw err;
  }
  // So that the first search after it is as fast as the later ones.
  await db.$executeRaw`ANALYZE "brand_foods"`;
  return n;
}

async function takeBack(db: PrismaClient, waits: typeof WAITS): Promise<number> {
  return db.$transaction(
    async (tx) => {
      await lock(tx, waits);
      const { rows } = await sizeOf(tx);
      // It waits ten seconds at most for the searches that run, and stands in the way of none for longer.
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '10s'`);
      await tx.$executeRaw`TRUNCATE "brand_foods"`;
      return rows;
    },
    { maxWait: 60_000, timeout: 120_000 },
  );
}

export async function main(
  args: string[],
  {
    log = (line: string): void => void process.stdout.write(`${line}\n`),
    connect = (url: string): PrismaClient => new PrismaClient({ datasourceUrl: url, log: [] }),
    env = process.env,
    waits = WAITS,
    pace = PACE,
  } = {},
): Promise<0 | 1 | 2> {
  const say = (line: string) => log(`[food list] ${line}`);
  const [what, file, more] = args;
  const known = what === 'take-back' ? file === undefined : ['look', 'load'].includes(what);
  if (!known || (what !== 'take-back' && !file) || more !== undefined) {
    say('usage: look <file>, load <file> or take-back');
    return 2;
  }
  const url = env.DIRECT_URL || env.DATABASE_URL || '';
  if (!/^postgres(ql)?:\/\//.test(url)) {
    say('usage: DIRECT_URL and DATABASE_URL are not set here');
    return 2;
  }
  let db: PrismaClient | undefined;
  try {
    if (what === 'take-back') {
      db = connect(url);
      const out = await takeBack(db, waits);
      say(`taken back: ${count(out)} foods are out, ${count((await sizeOf(db)).rows)} are left`);
      return 0;
    }
    const gz = readFileSync(file);
    const keys = await checked(gz, say);
    db = connect(url);
    await look(db, keys, say);
    if (what === 'look') {
      say('looked, nothing written');
      return 0;
    }
    const done = await load(db, gz, file, keys.length, say, waits, pace);
    const after = await sizeOf(db);
    const same = keys.length - done.inserted - done.updated;
    say(
      `loaded: ${count(done.inserted)} new, ${count(done.updated)} changed, ${count(same)} the same; ${count(after.rows)} foods of the list are in the database now (${mb(after.table)})`,
    );
    return 0;
  } catch (err) {
    const ours = err instanceof Stop || err instanceof BadRow;
    const why = ours ? err.message : describeFailure(err);
    // Of a lost connection nobody here knows whether the last word arrived, so nothing is claimed.
    say(
      ours || db === undefined
        ? `stopped, ${err instanceof Stop ? err.written : 'nothing written'}: ${why}`
        : `stopped, the database did not answer as it should (${why}); a look says what is there, and doing it again is safe`,
    );
    return 1;
  } finally {
    // A database that gives no answer does not hold the end of the run up either.
    await Promise.race([db?.$disconnect(), new Promise((done) => setTimeout(done, 5_000).unref())]);
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
