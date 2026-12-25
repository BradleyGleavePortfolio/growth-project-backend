// @ts-nocheck
// LO lens, throwaway: never merged. Undoes one part at a time in a copy of the repository and runs the change's own plain file on it.
import { execFileSync, spawn } from 'child_process';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';

const ROOT = process.cwd();
const BASE = '/tmp/lo-1430';
const P = 'src/packages/';
type Edit = [file: string, from: string | null, to: string];
const cases: Array<[string, string, Edit[]]> = [
  ['unchanged', 'own', []],
  ['main (red before)', 'own', [['MAIN', null, '']]],
  ['the hour is always nine', 'own', [[P + 'drip-fire-at.ts', 'const at = fields(payload).at ?? FIRST_HOUR;\n  return { fire_at: later', 'const at = FIRST_HOUR;\n  return { fire_at: later']]],
  ['the second reading of the clock', 'own', [[P + 'purchase-fanout.service.ts', 'planPiece(c, purchaseTime, now, zone)', 'planPiece(c, now, now, zone)']]],
  ['no 12 hours', 'own', [[P + 'text-gate.ts', "  if (isLate(row, now)) return skipped('more than 12 hours late');\n", '']]],
  ['created_at left out', 'own', [[P + 'text-gate.ts', 'Math.max(row.fire_at?.getTime() ?? 0, row.created_at.getTime())', '(row.fire_at?.getTime() ?? 0)']]],
  ['a second Day 1 after a lock', 'own', [[P + 'purchase-fanout.service.ts', 'if (isText(c) && (fannedOutBefore || got.has(c.id))) return [];', 'if (isText(c) && got.has(c.id)) return [];']]],
  ['the earlier purchase', 'own', [[P + 'purchase-fanout.service.ts', 'if (isText(c) && (fannedOutBefore || got.has(c.id))) return [];', 'if (isText(c) && fannedOutBefore) return [];']]],
  ['skipped comes back', 'own', [[P + 'purchase-fanout.service.ts', "d.status !== 'canceled' &&\n        d.status !== 'skipped',", "d.status !== 'canceled',"]]],
  ['a block undoes the purchase', 'own', [[P + 'purchase-fanout.service.ts', 'isSourceGone(err) || isBlocked(drop, err)', 'isSourceGone(err)']]],
  ['the gate west is gone', 'own', [[P + 'drip-dispatcher.cron.ts', "if (priorStatus === 'pending' && (await heldForHour(this.prisma, candidate, now))) continue;", '']]],
  ['mine: checked in by the date of the server', 'own', [[P + 'text-gate.ts', 'new Date(localDate(now, await clientZone(prisma, user_id)))', 'new Date(now.toISOString().slice(0, 10))']]],
  ['mine: a check-in Right away is sent inside the purchase', 'own', [[P + 'text-gate.ts', 'hasDay(row.cadence_kind) || isCheckIn(row) || isLate(row, now)', 'hasDay(row.cadence_kind) || isLate(row, now)']]],
  ['mine: a date bought on the day itself is over', 'own', [[P + 'drip-fire-at.ts', 'if (on < day1) return null;', 'if (on <= day1) return null;']]],
  ['mine: the held row is moved whatever its state', 'own', [[P + 'text-gate.ts', "where: { id: row.id, status: 'pending', fire_at: row.fire_at },", 'where: { id: row.id },']]],
  ['the two new cases on the change', 'btest', []],
  ['the two new cases with the fixes of the AUDIT', 'btest', [
    [P + 'drip-fire-at.ts', "  return (await resolveRecipientTimeZone(db, clientId)) ?? 'America/Los_Angeles';", "  const own = await resolveRecipientTimeZone(db, clientId);\n  if (own) return own;\n  const client = await db.user.findUnique({ where: { id: clientId }, select: { coach_id: true } });\n  const coach = client?.coach_id ? await resolveRecipientTimeZone(db, client.coach_id) : null;\n  return coach ?? 'America/Los_Angeles';"],
    [P + 'drip-fire-at.ts', "  zone: string,\n): { fire_at: Date; cadence_payload: object } {\n  const on = localDate(picked, zone);", "  zone: string,\n  coachZone = zone,\n): { fire_at: Date; cadence_payload: object } {\n  const on = localDate(picked, coachZone);"],
    [P + 'package-push.service.ts', 'planByHand(content, opts.fireAt, created_at, now, zone)', 'planByHand(content, opts.fireAt, created_at, now, zone, coachZone ?? zone)'],
    [P + 'package-push.service.ts', '    const seededDropIds = await this.prisma.$transaction(async (tx) => {', '    const coachZone = zones && (await resolveRecipientTimeZone(this.prisma, coachUserId));\n    const seededDropIds = await this.prisma.$transaction(async (tx) => {'],
    [P + 'package-push.service.ts', "import { isBlocked, leftToDispatcher } from './text-gate';", "import { isBlocked, leftToDispatcher } from './text-gate';\nimport { resolveRecipientTimeZone } from '../notifications/recipient-timezone';"],
  ]],
];

it('each part undone once', async () => {
  execFileSync('rm', ['-rf', '/tmp/lo-1430']);
  mkdirSync(BASE);
  const run = async (i: number) => {
    const [name, which, edits] = cases[i];
    const dir = join(BASE, `c${i}`);
    mkdirSync(dir);
    for (const f of ['src', 'test', 'package.json', 'tsconfig.json', 'jest.config.js', 'babel.config.js', 'prisma'])
      if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
    for (const [file, from, to] of edits) {
      if (file === 'MAIN') {
        execFileSync('rm', ['-rf', join(dir, 'src/packages')]);
        cpSync(join(ROOT, 'src/packages_main'), join(dir, 'src/packages'), { recursive: true });
        continue;
      }
      const was = readFileSync(join(dir, file), 'utf8');
      if (was.split(from).length !== 2) throw new Error(`${name}: not once in ${file}: ${from}`);
      writeFileSync(join(dir, file), was.replace(from, () => to));
    }
    if (which === 'btest') writeFileSync(join(dir, 'test/package-days.spec.ts'), readFileSync(join(ROOT, 'test/rls/lo-1430-btest-rls.spec.ts'), 'utf8').replace(/'\.\.\/\.\.\/src\//g, "'../src/").replace(/'\.\.\/utils\//g, "'./utils/"));
    writeFileSync(join(dir, 'jest.lo.js'), "const b = require('./jest.config.js');\nmodule.exports = { ...b, rootDir: __dirname, roots: ['<rootDir>/test'] };\n");
    const out = join(dir, 'out.json');
    let err = '';
    await new Promise((done) => {
      const p = spawn('npx', ['jest', '--config', 'jest.lo.js', 'test/package-days.spec.ts', '--runInBand', '--json', `--outputFile=${out}`], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEST_DATABASE_URL: '' } });
      p.stderr.on('data', (d) => (err += d));
      p.on('close', done);
    });
    if (!existsSync(out)) return `LO B ${name}: DID NOT RUN ${err.slice(0, 400)}`;
    const r = JSON.parse(readFileSync(out, 'utf8'));
    const red = r.testResults.flatMap((t) => t.assertionResults).filter((t) => t.status === 'failed').map((t) => t.title);
    return `LO B ${name}: ${r.numFailedTests} red of ${r.numTotalTests}${red.length ? ` | ${red.slice(0, 4).join(' | ')}` : ''}${r.numTotalTests ? '' : ` ${(r.testResults[0]?.message ?? '').slice(0, 400)}`}`;
  };
  const lines: string[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < cases.length) {
      const i = next++;
      lines[i] = await run(i).catch((e) => `LO B ${cases[i][0]}: ${e.message}`);
      process.stdout.write(`${lines[i]}\n`);
    }
  }));
  expect(lines.filter((l) => /DID NOT RUN|not once/.test(l))).toEqual([]);
}, 1_200_000);
