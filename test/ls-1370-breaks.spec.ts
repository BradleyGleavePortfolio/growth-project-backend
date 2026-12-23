/** LS round 1 on #1370: undoes one part of build.py at a time in this runner's own checkout. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build.py');
const whole = readFileSync(SCRIPT, 'utf8');
if (!process.env.GITHUB_ACTIONS) throw new Error('only on a throwaway runner');
afterEach(() => writeFileSync(SCRIPT, whole));

it.each<[string, string, string]>([
  ['X1 the pack: 20% over in place of 6%', 'OVER = 1.06', 'OVER = 1.20'],
  ['X2 a pack from 2,200 kcal in place of 1,500', 'MANY_KCAL = 1500', 'MANY_KCAL = 2200'],
  [
    'X3 the last amount in place of the first g or ml',
    "stated = min(amounts, key=lambda m: m[3][0].lower() in 'of', default=None)",
    'stated = amounts[-1] if amounts else None',
  ],
  ['X4 luck: one in two', 'BY_LUCK = 0.01 ', 'BY_LUCK = 0.5 '],
  ['X5 a fluid ounce of 30 ml', "'f': ('ml', 29.5735295625)", "'f': ('ml', 30)"],
  ['X6 twice as far as its digits', 'near = max(0.5 * 10', 'near = max(1.0 * 10'],
  [
    'X7 every amount goes out of the words',
    "words = AMOUNT.sub(lambda m: '' if same(m) else m[0], words)",
    "words = AMOUNT.sub('', words)",
  ],
  [
    'X8 the label calories are the last figure',
    'kcal = label if kcal is None else kcal',
    'kcal = label',
  ],
])(
  '%s is caught',
  (name, from, to) => {
    expect(whole.split(from)).toHaveLength(2);
    writeFileSync(SCRIPT, whole.replace(from, to));
    const r = spawnSync(
      'npx',
      ['jest', '--ci', '--runInBand', '--json', '--silent', 'test/brand-portions-be.spec.ts'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 },
    );
    const out = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as {
      numFailedTests: number;
      numTotalTests: number;
      testResults: { assertionResults: { status: string; title: string }[] }[];
    };
    const red = out.testResults.flatMap((t) =>
      t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title),
    );
    process.stdout.write(
      `\n● BREAK ${name}: ${out.numFailedTests} of ${out.numTotalTests} failed: ${red.slice(0, 4).join(' | ')}\n`,
    );
    expect(out.numFailedTests).toBeGreaterThan(0);
  },
  240_000,
);
