/** LO round 2: parts of the new lines undone one at a time; the PR's own spec has to turn red. */
// jest needs time here
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build.py');
const whole = readFileSync(SCRIPT, 'utf8');
const run = () => {
  const r = spawnSync(
    'npx',
    ['jest', '--ci', '--runInBand', 'test/brand-portions-be.spec.ts'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  return /Tests:\s+(?:(\d+) failed, )?/.exec(r.stderr)?.[1] ?? '0';
};
jest.setTimeout(300000);
afterEach(() => writeFileSync(SCRIPT, whole));

it.each<[string, string, string]>([
  ['control', 'BY_LUCK = 0.01', 'BY_LUCK = 0.01'],
  ['a tie goes too', 'abs(as_typed - kcal) < abs(', 'abs(as_typed - kcal) <= abs('],
  ['portions of 28 g are asked too', 'SHOWS_LITTLE = 0.3', 'SHOWS_LITTLE = 0.28'],
  ['two in three', 'SHOWS_LITTLE = 0.3', 'SHOWS_LITTLE = 0.67'],
  ['the amount of the site from above only', 'abs(quantity - size) > 0.01', '(quantity - size) > 0.01'],
  ['the amount of the site from below only', 'abs(quantity - size) > 0.01', '(size - quantity) > 0.01'],
  ['the amount of the site at 2%', '> 0.01 * size', '> 0.02 * size'],
  ['g beside fewer fluid ounces only', 'abs(amount(m) - size) <= (OVER', '(amount(m) - size) <= (OVER'],
  ['the label without its calories step', "('energy-kcal_100g', 5, 0)", "('energy-kcal_100g', 5, 1)"],
  ['its own reason is lost', 'return none(OTHER_AMOUNT)', 'return none(NOT_SHOWN)'],
  ['the page: a lower floor', 'more than 45,000 for', 'more than 4,500 for'],
])('%s', (name, from, to) => {
  expect(whole.split(from)).toHaveLength(2);
  writeFileSync(SCRIPT, whole.replace(from, to));
  const failed = run();
  process.stdout.write(`BREAK ${name}: ${failed} failed\n`);
  expect(failed === '0').toBe(name === 'control');
});
