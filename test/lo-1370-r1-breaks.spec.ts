/** LO lens, growth-project-backend#1370 round 1: breaks of the reviewer's own, one at a time, on a copy of the repo. */
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const BUILD = 'scripts/brand-foods/build.py';
const BREAKS: [string, string, string][] = [
  ['control: nothing changed', '', ''],
  ['ounces before g and ml', 'stated = min(amounts', 'stated = max(amounts'],
  ['one in twenty by luck', 'BY_LUCK = 0.01 ', 'BY_LUCK = 0.05 '],
  ['the pack: half more is allowed', 'OVER = 1.06 ', 'OVER = 1.5 '],
  ['a looser landing', '* size / 100, 0.01)', '* size / 100, 0.2)'],
  ['a stricter landing', '* size / 100, 0.01)', '* size / 100, 0.0)'],
  ['zeros at the end count as digits', "[2].rstrip('0'))\n        near", '[2])\n        near'],
  ['imperial fluid ounces', '29.5735295625', '28.4130625'],
  ['big and small letters differ', r2('oz)\\b\', re.I)'), r2('oz)\\b\')')],
  ['a plain space before g', "household += f' ({amount_text(tenth(size))}\\u00a0g)'", "household += f' ({amount_text(tenth(size))} g)'"],
  ['bottles is no drink word', "re.compile(r'\\bbottles?\\b|", "re.compile(r'\\bbottle\\b|"],
  ['the count is taken before older rows go', "servings[source][portion] = foods", "servings[source][portion] = serving.get(portion, 0)"],
  ['the reason goes away', "    if why:\n        return None, None, why\n", ''],
  ['protein to half a gram', "('proteins_100g', 1)", "('proteins_100g', 0.5)"],
  ['1,500 kcal: more, not as many', 'or kcal >= MANY_KCAL', 'or kcal > MANY_KCAL'],
  ['the pack is not asked when no figure fits', "        return none(OVER_PACK)\n", "        pass\n"],
];
function r2(s: string) {
  return s;
}

describe('breaks', () => {
  const lines: string[] = [];
  it.each(BREAKS)('%s', (name, from, to) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'lo1370-')), 'w');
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
      ['--ci', '--runInBand', '--json', `--outputFile=${out}`, 'test/brand-portions-be.spec.ts', 'test/brand-foods-file.spec.ts'],
      { cwd: dir, stdio: 'ignore' },
    );
    const r = JSON.parse(readFileSync(out, 'utf8'));
    const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) =>
      t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
    lines.push(`BREAK ${name}: ${r.numFailedTests} failed, ${r.numPassedTests} passed; ${red.slice(0, 3).join(' ; ')}`);
    execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: ROOT, stdio: 'ignore' });
  }, 240_000);
  afterAll(() => process.stdout.write(`${lines.join('\n')}\n`));
});
