/** LS lens: each line that guards the way back undone alone; the named cases that turn red. Works on copies of the tree. */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const URL_ = process.env.TEST_DATABASE_URL ?? '';
const E = 'src/workout-builder/plan-day-edits.ts';
const S = 'src/workout-builder/plan-days.service.ts';
const L = 'src/workout-builder/plan-day-later.ts';
const MEM = ['test/plan-day-undo.spec.ts', 'test/plan-days-tell-be.spec.ts'];
const LATER = ['test/plan-day-later.spec.ts'];
const LIVE = 'live';
type Break = [string, string, string, string, string[] | typeof LIVE];
const BREAKS: Break[] = [
  ['h00 nothing undone, in memory', E, '', '', [...MEM, ...LATER]],
  ['h00 nothing undone, live', S, '', '', LIVE],
  ['h01 any change is taken for the latest one', E, 'if (!edits?.last || edits.last.change_id !== changeId) return null;', 'if (!edits?.last) return null;', MEM],
  ['h02 what stands is not compared', E, 'if (last.version !== versionText(rows, stands)) return null;', '', MEM],
  ['h03 the writer of the old note is not kept', E, '      note_by_before: edits?.note_by ?? null,\n', '', MEM],
  ['h04 the last version, whoever ended it', E, 'versions.find((v) => v.change_id === changeId)', 'versions[versions.length - 1]', MEM],
  ['h05 only numbers that stand now', E, '{ ...by, note, note_by }, before.rows)', '{ ...by, note, note_by })', MEM],
  ['h06 the note is signed by who takes back', E, '  if (change.note_by !== undefined) return change.note_by;\n', '', MEM],
  ['h07 the note stays as it is', E, 'return back && { ...back, note };', 'return back && { ...back, note: stands };', MEM],
  ['h08 the old numbers come back', E, 'return back && { ...back, note };', 'return back && { ...back, rows: before.rows, note };', MEM],
  ['h09 a finished day too', S, 'if (!d || d.completed_at || d.skipped_at) return [];', 'if (!d || d.skipped_at) return [];', LIVE],
  ['h10 a day left out too', S, 'if (!d || d.completed_at || d.skipped_at) return [];', 'if (!d || d.completed_at) return [];', LIVE],
  ['h11 a damaged day too', S, 'const next = whole ? takenBack(day, change_id, by) : null;', 'const next = takenBack(day, change_id, by);', LIVE],
  ['h12 the same key is not known', S, 'if (known.length > 0) return known.map((d) => d.id);', '', LIVE],
  ['h13 the note of the day is not written', S, '          data: { client_note: next.note },', '          data: { client_note: day_note(id) },', LIVE],
  ['h14 the key of the change itself', S, "if (key === change_id) throw new BadRequestException('change_id: is the key of this request');", '', LIVE],
  ['h15 no look at the access below the lock', S, '    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);\n    return tx', '    return tx', LIVE],
  ['h16 no lock', S, 'ORDER BY "id" FOR UPDATE`', 'ORDER BY "id"`', LIVE],
  ['h17 the exercises are not written', S, 'rows: next.rows === day.rows ? undefined : next.rows,', 'rows: undefined,', LIVE],
  ['h18 the days of any client', S, 'where: { id: { in: ids }, client_id: clientId },\n      select: WEEK_DAY,', 'where: { id: { in: ids } },\n      select: WEEK_DAY,', LIVE],
  ['h19 the first look at the access', S, '    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);\n    // Every day', '    // Every day', LIVE],
  ['h20 audit outside the transaction', S, "await this.audit.writeTx(tx, {\n        action: AuditAction.COACH_PLAN_DAY_CHANGED,\n        ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },\n        ...{ targetUserId: clientId, targetType: 'workout_assignment', targetId: days[0].id },", "void this.audit.write({\n        action: AuditAction.COACH_PLAN_DAY_CHANGED,\n        ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },\n        ...{ targetUserId: clientId, targetType: 'workout_assignment', targetId: days[0].id },", LIVE],
  ['h21 told of every day, also one that reads the same', S, 'if (before !== dayText(next.rows, next.note)) was.set(id, before);', 'was.set(id, before);', MEM],
  ['h22 the lists in the order of the database', S, 'return { back: ids.filter(went), stayed', 'return { back, stayed', LIVE],
  ['h23 no order in the lock', S, 'ORDER BY "id" FOR UPDATE`', 'FOR UPDATE`', LIVE],
  ['p1 one more than may', L, 'times(listed) + more) continue;', 'times(listed) + more + 1) continue;', LATER],
  ['p2 what that day had more counts', L, 'if (times(placed.map(keyOfRow)) >= times(listed) + more) continue;', 'if (times(placed.map(keyOfRow)) >= times(listed)) continue;', LATER],
  ['p3 the next one behind the one that did not come', L, 'times(listed) + more) continue;', 'times(listed) + more) { last = r; continue; }', LATER],
  ['p4 no first weight', L, 'if (own && keyOfRow(own) === keyOfRow(rest)) {', 'if (false as boolean && own) {', LATER],
  ['p5 the first weight also where it does not fit', L, 'rest.weight_lbs = fits(own, rest) ? own.weight_lbs : null;', 'rest.weight_lbs = own.weight_lbs;', LATER],
  ['p6 a day that reads the same is changed', L, 'return placed.length === 0 || asItWas ? null', 'return placed.length === 0 ? null', LATER],
];

it('LS breaks', async () => {
  const say = (x: string) => process.stdout.write(`LS| ${x}\n`);
  const here = process.cwd();
  const admin = new URL(URL_);
  admin.pathname = '/postgres';
  admin.search = '';
  const run = (cwd: string, args: string[], url: string) =>
    new Promise<string>((done) => {
      const env = { ...process.env, CI: 'true', TEST_DATABASE_URL: url };
      delete (env as any).JEST_WORKER_ID;
      const p = spawn('npx', ['jest', ...args, '--runInBand', '--testTimeout=60000', '--json', '--outputFile=out.json'], { cwd, env, stdio: 'ignore' });
      p.on('close', () => {
        try {
          const o = JSON.parse(readFileSync(join(cwd, 'out.json'), 'utf8'));
          const red = o.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
          const broken = o.numRuntimeErrorTestSuites;
          done(`${red.length} red of ${o.numPassedTests + o.numFailedTests}${broken ? ` BROKEN ${broken}` : ''} | ${red.map((x: string) => x.slice(0, 90)).join(' ; ')}`);
        } catch (e) {
          done(`no report ${(e as Error).message}`);
        }
      });
    });
  const work = BREAKS.map((b, i) => {
    const db = `ls_break_${i}`;
    if (b[4] === LIVE) execFileSync('psql', [admin.toString(), '-XAtq', '-c', `CREATE DATABASE ${db} TEMPLATE rls_replay`]);
    return { b, i, db };
  });
  const one = async ({ b, i, db }: (typeof work)[number]) => {
    const [name, file, from, to, how] = b;
    const cwd = `/tmp/ls-breaks/${i}`;
    mkdirSync(cwd, { recursive: true });
    for (const f of ['src', 'test', 'prisma', 'jest.config.js', 'jest.rls.config.js', 'package.json', 'tsconfig.json']) cpSync(join(here, f), join(cwd, f), { recursive: true });
    symlinkSync(join(here, 'node_modules'), join(cwd, 'node_modules'));
    const text = readFileSync(join(cwd, file), 'utf8');
    if (from) {
      const at = text.split(from).length - 1;
      if (at !== 1) return say(`KILL ${name}: the line was found ${at} times`);
      writeFileSync(join(cwd, file), text.replace(from, () => to.replace('day_note(id)', 'days.find((x) => x.id === id)!.day.note')));
    }
    const url = new URL(URL_);
    url.pathname = `/${db}`;
    const args = how === LIVE ? ['--config', 'jest.rls.config.js', 'test/rls/plan-days-save-be.spec.ts', '-t', 'taken back|at once with one key|a client who moves|over 12 days'] : ['--config', 'jest.config.js', ...how];
    say(`KILL ${name}: ${await run(cwd, args, url.toString())}`);
  };
  const queue = [...work];
  await Promise.all([1, 2, 3, 4].map(async () => { for (let w = queue.shift(); w; w = queue.shift()) await one(w); }));
}, 1_500_000);
