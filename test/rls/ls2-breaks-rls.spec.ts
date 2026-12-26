/* LS round 2 of #1430: each point undone once, in a copy of the code; and the change together with #1440. */
import { spawn } from 'child_process';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

const ROOT = resolve(__dirname, '../..');
const say = (line: string) => process.stdout.write(`LS2| ${line}\n`);
const fire = 'src/packages/drip-fire-at.ts';
const gate = 'src/packages/text-gate.ts';
const push = 'src/packages/package-push.service.ts';
const contents = 'src/packages/package-contents.service.ts';
const BREAKS: Array<[string, string, string, string]> = [
  ['nothing', fire, '', ''],
  ['1 the picked day on the clock of the client', fire, 'const day = localDate(picked, pressed ?? zone);', 'const day = localDate(picked, zone);'],
  ['1 the head coach and not who presses', push, 'opts.pressedBy ?? coachUserId', 'coachUserId'],
  ['1 today on the clock of the client', fire, 'day <= localDate(now, pressed ?? zone)', 'day <= localDate(now, zone)'],
  ['1 the route does not say who presses', 'src/packages/package-contents.controller.ts', 'pressedBy: req.user.id,', ''],
  ['2 the phone of the coach left out', fire, "const guess = typeof coach === 'string' ? await coachZone(db, coach) : await coach();", 'const guess = null as string | null;'],
  ['2 the purchase asks for nobody', 'src/packages/purchase-fanout.service.ts', 'clientClock(tx, purchaseRow.client_user_id, purchaseRow.coach_user_id)', "clientClock(tx, purchaseRow.client_user_id, '')"],
  ['2 the gate asks for nobody', gate, 'clientClock(prisma, purchase.client_user_id, purchase.coach_user_id)', "clientClock(prisma, purchase.client_user_id, '')"],
  ['3 no early look', fire, 'return own || hour < east ? hour : east;', 'return hour;'],
  ['3 no early mark at a purchase', fire, '...(!own && { early: true as const })', ''],
  ['3 no early mark by hand', fire, '...(!clock.own && { early: true }),', ''],
  ['3 the zone of the coach counts as the own one', fire, "own: found.source !== 'assigned_coach'", 'own: true'],
  ['3 push to existing judges by the early look', contents, 'if (!hour || hour <= now) return {};', 'if (next.fire_at <= now) return {};'],
  ['4 a guess moves a row planned on the own zone', gate, 'if (!own && !plan.early) return false;', ''],
  ['5 the update without the hour it read', gate, "status: 'pending', fire_at: row.fire_at }", "status: 'pending' }"],
  ['5 the update without the status', gate, "id: row.id, status: 'pending', fire_at", 'id: row.id, fire_at'],
];
jest.setTimeout(1_200_000);

const tree = (name: string) => {
  const dir = join('/tmp', 'ls2', name);
  mkdirSync(join(dir, 'test/rls'), { recursive: true });
  for (const f of [
    ...['src', 'test/utils', 'test/jest.setup.ts', 'test/__mocks__', 'jest.config.js', 'babel.config.js'],
    ...['jest.rls.config.js', 'package.json', 'tsconfig.json', 'test/package-days.spec.ts'],
    ...['test/package-push.service.spec.ts', 'test/package-contents-push-to-existing.spec.ts'],
    'test/rls/ls2-world-rls.spec.ts',
  ])
    cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
};
const run = (dir: string, config: string, specs: string[]) =>
  new Promise<{ total: number; red: string[]; broken: number }>((done) => {
    const out = join(dir, `${config}.json`);
    const args = ['jest', '--config', config, ...specs, '--runInBand', '--json', `--outputFile=${out}`];
    const child = spawn('npx', args, { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('close', () => {
      const r = JSON.parse(readFileSync(out, 'utf8'));
      const red = r.testResults.flatMap((t: { assertionResults: Array<{ status: string; fullName: string }> }) =>
        t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName),
      );
      done({ total: r.numTotalTests, red, broken: r.numRuntimeErrorTestSuites });
    });
  });
const PLAIN = ['test/package-days.spec.ts', 'test/package-push.service.spec.ts', 'test/package-contents-push-to-existing.spec.ts'];

it('LS2 D: each part undone', async () => {
  const waiting = BREAKS.map((b, i) => ({ b, i }));
  const lines: string[] = [];
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [[what, file, from, to], i] = [next.b, next.i];
      const dir = tree(`b${i}`);
      const code = readFileSync(join(dir, file), 'utf8');
      if (from && code.split(from).length !== 2) {
        lines[i] = `D ${what}: NOT FOUND ONCE`;
        continue;
      }
      if (from) writeFileSync(join(dir, file), code.replace(from, () => to));
      const { total, red, broken } = await run(dir, 'jest.config.js', PLAIN);
      lines[i] = `D ${what}: ${red.length} red of ${total}, ${broken} broken files; ${red[0] ?? 'none'}`;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  lines.forEach(say);
  expect(lines.filter((l) => /NOT FOUND|[1-9] broken/.test(l))).toEqual([]);
});

it('LS2 E: together with #1440 (COACH-ZONE-BE)', async () => {
  const dir = tree('with-1440');
  const from = join(ROOT, 'test/rls/ls2-fixtures');
  cpSync(join(from, 'recipient-timezone.txt'), join(dir, 'src/notifications/recipient-timezone.ts'));
  cpSync(join(from, 'coach-calendar-zone.txt'), join(dir, 'src/scheduling/coach-calendar-zone.ts'));
  const plain = await run(dir, 'jest.config.js', PLAIN);
  const mine = await run(dir, 'jest.rls.config.js', ['test/rls/ls2-world-rls.spec.ts']);
  for (const [name, r] of Object.entries({ plain, mine })) {
    say(`E ${name}: ${r.red.length} red of ${r.total}, ${r.broken} broken files`);
    r.red.forEach((line) => say(`E ${name} red: ${line}`));
  }
  expect([plain.broken, mine.broken]).toEqual([0, 0]);
});
