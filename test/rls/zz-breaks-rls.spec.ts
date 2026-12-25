import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const O = 'src/onboarding/onboarding.service.ts';
const R = 'src/roman/context/roman-client-context.service.ts';
const live = 'test/rls/signup-keeps-coach-rls.spec.ts';
type Break = [string, string, string, string];
const breaks: Break[] = [
  ['0 nothing broken', O, 'x', 'x'],
  ['1 the row is dated with the start of the end', O, 'live && live.effective_from >= now ? new Date(+live.effective_from + 1) : now,', 'now,'],
  ['2 a health yes is not told', R, 'known.maintenance_hold || known.no_deficit_under_18', 'known.no_deficit_under_18'],
  ['3 an age under 18 is not told', R, 'known.maintenance_hold || known.no_deficit_under_18', 'known.maintenance_hold'],
  ["4 a coach's number told as held", R, 'byCoach ? false : known', 'known'],
  ['5 worked out as of today', R, 'macroTarget?.effective_from ?? now);', 'now);'],
  ['6 the method line without the holds', R, 'A yes in the health questions takes ', 'It takes '],
  ['7 the health answers not asked', R, 'computeMacros({ ...worked.inputs, screening_yes })', 'computeMacros(worked.inputs)'],
  ['8 the fact is not handed on', R, '        held,\n      },\n      today: {', '      },\n      today: {'],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
const lines: string[] = [];
const run = (args: string[], env: NodeJS.ProcessEnv) => {
  spawnSync('npx', ['jest', ...args, '--runInBand', '--json', '--outputFile=/tmp/zz.json'], { env });
  const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
  const red: string[] = [];
  for (const f of out.testResults) {
    if (f.assertionResults.length === 0) red.push(`DID NOT RUN: ${String(f.message).slice(0, 300)}`);
    for (const a of f.assertionResults)
      if (a.status !== 'passed') red.push(`${a.title} | ${(String(a.failureMessages[0]).match(/Received: .*/) ?? [''])[0]}`);
  }
  return `ran ${out.numTotalTests} | red ${red.length}${red.map((r) => `\nBREAKRED   ${r}`).join('')}`;
};
breaks.forEach(([name, file, from, to], n) => {
  const before = readFileSync(file, 'utf8');
  if (n > 0) {
    const times = before.split(from).length - 1;
    if (times !== 1) {
      lines.push(`BREAK ${name} | NOT DONE: found ${times} times`);
      return;
    }
    writeFileSync(file, before.replace(from, () => to));
  }
  sql('DROP DATABASE IF EXISTS zz_break WITH (FORCE)');
  sql('CREATE DATABASE zz_break TEMPLATE rls_replay');
  const env = { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_break` };
  const said = run(['--config', 'jest.rls.config.js', live, '--testTimeout=60000'], env);
  writeFileSync(file, before);
  lines.push(`BREAK ${name} | ${said}`);
});
const units = ['r4d-context-floor', 'roman-client-context.spec', 'roman-context-core', 'r11-seams', 'roman-client-context-injection', 'roman-context-round2', 'roman-context-a2-fixes'];
const { TEST_DATABASE_URL: _url, ...plain } = process.env;
lines.push(`UNITS ${run(['--config', 'jest.config.js', ...units.map((u) => `test/roman/${u}`)], plain)}`);

it('every break is run', () => {
  process.stdout.write(`\n${lines.join('\n')}\n`);
  expect(lines.filter((l) => l.includes('NOT DONE'))).toEqual([]);
});
