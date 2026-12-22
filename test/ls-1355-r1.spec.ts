/**
 * Review tests for growth-project-backend#1355 (LS lens, round 1), as its AUDIT gives them: C1 and C2 fail at
 * 6b42be7ab36023116f0690090e577ff518bbc547. Only laid out anew below this comment.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SCRIPT = 'scripts/brand-foods/build.py';
const source = ['usda-branded', 'off-us'].map((d) => {
  const dir = join('test/fixtures/brand-foods', d);
  const [name] = readdirSync(dir);
  return { name, text: readFileSync(join(dir, name), 'utf8') };
});
/** What the report says about these two files, without paths, bytes and times. */
function report(...edits: ((text: string) => string)[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1355-'));
  const files = source.map(({ name, text }, i) => {
    writeFileSync(join(dir, name), edits[i](text));
    return join(dir, name);
  });
  const run = spawnSync('python3', [SCRIPT, ...files, join(dir, 'out.gz')], { encoding: 'utf8' });
  const facts = Object.entries(JSON.parse(run.stdout) as Record<string, unknown>);
  return Object.fromEntries(facts.filter(([k]) => /^(out|.*bytes|run_seconds)$/.test(k) === false));
}
const same = (text: string) => text;
const noMakers = (text: string) => text.replace(/"brandOwner":"[^"]*",/g, '');
function noBrands(text: string): string {
  const at = text.split('\n')[0].split('\t').indexOf('brands');
  const blank = (line: string) => line.split('\t').map((c, i) => (i === at ? '' : c));
  return text
    .split('\n')
    .map((l, n) => (n === 0 ? l : blank(l).join('\t')))
    .join('\n');
}

it.each<[string, (text: string) => string, (text: string) => string]>([
  ['every Open Food Facts brand cell is empty', same, noBrands],
  ['no USDA food has a maker', noMakers, same],
])('C1: %s, and the report says so', (_name, usda, off) => {
  expect(report(usda, off)).not.toEqual(report(same, same));
});

it('C2: the command under "Run", copied from the file, is one command with three files', () => {
  const lines = /\nRun:\n([^]*? brand-foods\.jsonl\.gz)\n/.exec(readFileSync(SCRIPT, 'utf8'))?.[1];
  const shell = spawnSync('bash', ['-c', `python3() { echo "$#"; }\n${lines}`], {
    encoding: 'utf8',
  });
  expect([shell.stdout, shell.stderr]).toEqual(['4\n', '']);
});
