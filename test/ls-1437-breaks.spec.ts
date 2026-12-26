/** LS lens on growth-project-backend#1437: the red proof again, and breaks of the lens's own, each alone, against the builder's cases. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '..');
const at = (p: string) => resolve(root, p);
const OUT = at('ls-breaks.json');
const CLIPS = 'src/exercise-library/exercise-clips.ts';
const CONTROLLER = 'src/exercise-library/exercise-library.controller.ts';
const CATALOG = 'src/exercise-catalog/exercise-catalog.service.ts';

function run(all = false): { failed: string[]; passed: number } {
  if (existsSync(OUT)) rmSync(OUT);
  const args = ['jest', '--ci', '--runInBand', 'test/exercise-clips.spec.ts', '--json', `--outputFile=${OUT}`];
  if (!all) args.push('-t', '^(?!scripts)');
  spawnSync('npx', args, { cwd: root, encoding: 'utf8', timeout: 240_000 });
  const { testResults } = JSON.parse(readFileSync(OUT, 'utf8'));
  const cases = testResults.flatMap((f: any) => f.assertionResults);
  return {
    failed: cases.filter((c: any) => c.status === 'failed').map((c: any) => c.title),
    passed: cases.filter((c: any) => c.status === 'passed').length,
  };
}
const say = (name: string, r: { failed: string[]; passed: number }) =>
  process.stderr.write(`\n● [ls] ${name}: ${r.failed.length} red, ${r.passed} green${r.failed.length ? `: ${r.failed.slice(0, 6).join(' | ')}` : ''}\n`);

it('the head as it is: all green', () => {
  const r = run(true);
  say('head', r);
  expect(r.failed).toEqual([]);
  expect(r.passed).toBeGreaterThan(30);
}, 300_000);

it('red proof: the five source files as on main and the new ones away', () => {
  const files = [
    'src/exercise-library/exercise-library.controller.ts', 'src/exercise-library/exercise-library.module.ts', 'src/exercise-library/exercise.entity.ts',
    CATALOG, 'src/exercise-catalog/exercise-catalog.module.ts',
  ];
  const kept = files.map((f) => readFileSync(at(f), 'utf8'));
  const away = [CLIPS, 'scripts/exercise-clip-names.ts'];
  try {
    for (const f of files) writeFileSync(at(f), readFileSync(at(`test/ls-main/${f.split('/').pop()}.txt`), 'utf8'));
    for (const f of away) renameSync(at(f), at(`${f}.away`));
    const r = run(true);
    say('main', r);
    process.stderr.write(r.failed.map((t) => `● [ls] red on main: ${t}\n`).join(''));
    expect(r.failed.length).toBeGreaterThanOrEqual(20);
  } finally {
    files.forEach((f, i) => writeFileSync(at(f), kept[i]));
    for (const f of away) renameSync(at(`${f}.away`), at(f));
  }
}, 300_000);

const BREAKS: Array<[string, string, string, string]> = [
  ['a read that is never let go', CLIPS, 'this.reading = null;\n      });', 'void 0;\n      });'],
  ['the link of the first file for every exercise', CLIPS, '? this.sign(file) : null', '? this.sign([...this.files][0]) : null'],
  ['the text asked for in place of the id of the row', CONTROLLER, 'linkFor(exercise.id)', 'linkFor(id)'],
  ['the row of the list itself changed', CONTROLLER, "{ ...exercise, video_url: link, video_provider: 'own' }", "Object.assign(exercise, { video_url: link, video_provider: 'own' })"],
  ['no word for where it comes from', CONTROLLER, "video_provider: 'own'", 'video_provider: null'],
  ['a look of 1600 ms', CLIPS, 'LOOK_MS = 1_500', 'LOOK_MS = 1_600'],
  ['read again one step after ten minutes', CLIPS, 'Date.now() >= this.nextRead', 'Date.now() > this.nextRead'],
  ['the clip by the name in the address of the catalog', CATALOG, 'linkFor(row.source_ref)', 'linkFor(idOrSlug)'],
  ['a link found is thrown away in the catalog when a Mux id stands in the row', CATALOG, 'if (detail.playbackUrl) return detail;', 'if (detail.playbackUrl || row.mux_playback_id) return detail;'],
  ['the list grows while it is read', CLIPS, 'names.add(file.name);', '{ names.add(file.name); this.files = names; }'],
  ['a read given up is not stopped', CLIPS, ', { signal }', ''],
  ['fresh for eleven minutes', CLIPS, 'FRESH_MS = 10 * 60_000', 'FRESH_MS = 11 * 60_000'],
];
it.each(BREAKS)('break: %s', (name, file, from, to) => {
  const kept = readFileSync(at(file), 'utf8');
  expect(kept.split(from)).toHaveLength(2);
  try {
    writeFileSync(at(file), kept.replace(from, () => to));
    say(name, run());
  } finally {
    writeFileSync(at(file), kept);
  }
}, 300_000);
