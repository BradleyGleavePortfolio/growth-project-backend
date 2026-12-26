/** LO: each break alone, the change's own cases run on it. A case here is red when no case of theirs caught the break. */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const CLIPS = 'src/exercise-library/exercise-clips.ts';
const CATALOG = 'src/exercise-catalog/exercise-catalog.service.ts';
const CONTROLLER = 'src/exercise-library/exercise-library.controller.ts';
const COMMAND = 'scripts/exercise-clip-names.ts';
const OUT = 'lo-out.json';
function theirs(): { red: string[]; broken: number; total: number } {
  rmSync(OUT, { force: true });
  spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', '--ci', '--runInBand', 'test/exercise-clips.spec.ts', '--json', `--outputFile=${OUT}`], { encoding: 'utf8', timeout: 200_000 });
  const r = JSON.parse(readFileSync(OUT, 'utf8'));
  return { red: r.testResults[0].assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title), broken: r.numRuntimeErrorTestSuites, total: r.numTotalTests };
}
const note = (name: string, r: ReturnType<typeof theirs>) => process.stdout.write(`LO-BREAK ${name}: ${r.red.length} of ${r.total} red, broken ${r.broken}: ${r.red.slice(0, 4).join(' | ')}\n`);

const BREAKS: Array<[string, string, string, string]> = [
  ['01 a Mux link this caller may not have fills in where there is no clip', CATALOG, '(await this.clips?.linkFor(row.source_ref)) ?? null }', '(await this.clips?.linkFor(row.source_ref)) ?? this.toDetailDto(row).playbackUrl }'],
  ['02 the read is not let go when it is given up', CLIPS, '      stop.abort();\n', ''],
  ['03 pages overlap by nothing and skip rows', CLIPS, 'offset += PAGE', 'offset += PAGE + 1'],
  ['04 the controller asks with the words of the caller', CONTROLLER, 'linkFor(exercise.id)', 'linkFor(id)'],
  ['05 a full last page ends the read', CLIPS, 'data.length < PAGE', 'data.length <= PAGE'],
  ['06 a removed file stays in the list', CLIPS, 'this.files = files;', 'this.files = new Set([...this.files, ...files]);'],
  ['07 the link is kept and given again to the next caller', CLIPS, 'return data.signedUrl;', 'return (this as any).kept ??= data.signedUrl;'],
  ['08 the answer names another provider', CONTROLLER, "video_provider: 'own'", "video_provider: 'mux'"],
  ['09 the shared row of the list itself gets the link', CONTROLLER, '{ ...exercise, video_url: link,', 'Object.assign(exercise, { video_url: link,'],
  ['10 one file for every exercise', CLIPS, "`${row.id.slice('seed:'.length)}.mp4`", "'push-003.mp4'"],
  ['11 the command says a file is there whatever its letters', COMMAND, '!files.includes(`${row.id}.mp4`)', '!files.some((f) => f.toLowerCase() === `${row.id}.mp4`)'],
];

it('LO red proof: the change taken out, the cases alone', () => {
  mkdirSync('lo-kept', { recursive: true });
  const back: Array<[string, string]> = [
    ['src/exercise-catalog/exercise-catalog.module.ts', 'exercise-catalog.module.ts'], [CATALOG, 'exercise-catalog.service.ts'],
    [CONTROLLER, 'exercise-library.controller.ts'], ['src/exercise-library/exercise-library.module.ts', 'exercise-library.module.ts'], ['src/exercise-library/exercise.entity.ts', 'exercise.entity.ts'],
  ];
  for (const [path, name] of back) { copyFileSync(path, `lo-kept/${name}`); copyFileSync(`test/lo-main/${name}.txt`, path); }
  renameSync(CLIPS, 'lo-kept/clips.ts'); renameSync(COMMAND, 'lo-kept/names.ts');
  try {
    const r = theirs();
    note('RED PROOF', r);
    process.stdout.write(`LO-RED ${r.red.join('\nLO-RED ')}\n`);
    expect(r.broken).toBe(0);
    expect(r.red.length).toBeGreaterThan(15);
  } finally {
    for (const [path, name] of back) copyFileSync(`lo-kept/${name}`, path);
    renameSync('lo-kept/clips.ts', CLIPS); renameSync('lo-kept/names.ts', COMMAND);
  }
}, 240_000);

it.each(BREAKS)('LO break %s', (name, path, from, to) => {
  const was = readFileSync(path, 'utf8');
  expect(was.split(from)).toHaveLength(2);
  let now = was.replace(from, () => to);
  if (name.startsWith('09')) now = now.replace("video_provider: 'own' } : exercise", "video_provider: 'own' }) : exercise");
  writeFileSync(path, now);
  try {
    const r = theirs();
    note(name, r);
    expect(r.broken).toBe(0);
    expect(r.red).not.toEqual([]);
  } finally {
    writeFileSync(path, was);
  }
}, 240_000);

it('LO after all of it their cases are green again', () => {
  const r = theirs();
  note('NOTHING BROKEN', r);
  expect([r.red, r.broken, existsSync(CLIPS)]).toEqual([[], 0, true]);
}, 240_000);
