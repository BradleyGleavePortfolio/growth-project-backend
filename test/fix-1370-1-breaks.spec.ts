/** FIX-1370-1: the new lines undone one at a time, on a copy (a lane file, never committed). */
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const BUILD = 'scripts/brand-foods/build.py';
const BREAKS: [string, string, string][] = [
  ['control', '', ''],
  ['the calories are not asked', ' or abs(as_typed - kcal) < abs(divided - kcal)', ''],
  ['every figure is read as typed too', '(typed if 2 * near >= SHOWS_LITTLE * step else eaten)', 'typed'],
  ['only a figure that shows nothing is asked', 'SHOWS_LITTLE = 0.3 ', 'SHOWS_LITTLE = 1 '],
  ['fat of 4 kcal', "('fat_100g', 0.5, 9)", "('fat_100g', 0.5, 4)"],
  ['protein of 0 kcal', "('proteins_100g', 1, 4)", "('proteins_100g', 1, 0)"],
  ['carbohydrate of 0 kcal', "('carbohydrates_100g', 1, 4)", "('carbohydrates_100g', 1, 0)"],
  ['the amount of the site is not asked', '        return none(OTHER_AMOUNT)\n', '        pass\n'],
  ['the amount of the site: 10%', 'abs(quantity - size) > 0.01 * size', 'abs(quantity - size) > 0.1 * size'],
  ['the amount of the site: to the dot', 'abs(quantity - size) > 0.01 * size', 'abs(quantity - size) > 0.0001 * size'],
  ['ounces of weight become ml', 'if one == 1 and A_DRINK', 'if A_DRINK'],
  ['any fluid ounces do', '<= (OVER - 1) * size for m', '<= 99 * size for m'],
  ['fluid ounces to the dot', '<= (OVER - 1) * size for m', '<= 0 for m'],
  ['8% over the pack', 'OVER = 1.06 ', 'OVER = 1.08 '],
  ['a word is left alone', '|\\b(?:about|approx\\.?)$', ''],
  ['an or in front', '|^or | or$', '| or$'],
  ['a space before a bracket ends', "re.sub(r' (?=[)\\]])', '', ' '.join(words.split()))", "' '.join(words.split())"],
  ['a mark left behind', "r'\\1', household).strip(marks)", "r'\\1', household)"],
  ['page: the number for good', 'more than 45,000 for Open Food Facts', 'many for Open Food Facts'],
  ['page: a load that ends early', 'either every row is written or\n     none', 'nothing is written or\n     none'],
];

describe('breaks', () => {
  const lines: string[] = [];
  it.each(BREAKS)('%s', (name, from, to) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'fix1370-')), 'w');
    execFileSync('git', ['worktree', 'add', '--detach', '-f', dir, 'HEAD'], { cwd: ROOT, stdio: 'ignore' });
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
    if (from) {
      const text = readFileSync(join(dir, BUILD), 'utf8');
      expect(text.split(from).length).toBe(2);
      writeFileSync(join(dir, BUILD), text.replace(from, () => to));
    }
    const out = join(dir, 'out.json');
    spawnSync(
      join(ROOT, 'node_modules/.bin/jest'),
      ['--ci', '--runInBand', '--json', `--outputFile=${out}`, 'test/brand-portions-be.spec.ts'],
      { cwd: dir, stdio: 'ignore' },
    );
    const r = JSON.parse(readFileSync(out, 'utf8'));
    const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) =>
      t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
    lines.push(`BREAK ${name}: ${r.numFailedTests} failed, ${r.numPassedTests} passed; ${red.slice(0, 2).join(' ; ')}`);
    execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: ROOT, stdio: 'ignore' });
    expect(name === 'control' ? r.numFailedTests === 0 : r.numFailedTests > 0).toBe(true);
  }, 240_000);
  afterAll(() => process.stdout.write(`${lines.join('\n')}\n`));
});
