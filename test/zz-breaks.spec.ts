/** CLIPS-ON-BE, only on the lane, never merged: each part undone alone, then test/exercise-clips.spec.ts runs on it. */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLIPS = 'src/exercise-library/exercise-clips.ts';
const CONTROLLER = 'src/exercise-library/exercise-library.controller.ts';
const LIBRARY = 'src/exercise-library/exercise-library.service.ts';
const CATALOG = 'src/exercise-catalog/exercise-catalog.service.ts';
const MODULE = 'src/exercise-catalog/exercise-catalog.module.ts';
const COMMAND = 'scripts/exercise-clip-names.ts';
type Edit = [file: string, from: string, to: string];
const LINKED = `const link = await this.clips?.linkFor(exercise.id);`;
const WITH_CLIPS: Edit[] = [
  [LIBRARY, `import { Injectable, NotFound`, `import { Injectable, Optional, NotFound`],
  [LIBRARY, `import { Exercise, Ex`, `import { ExerciseClips } from './exercise-clips';\nimport { Exercise, Ex`],
  [LIBRARY, `constructor(private readonly config: ConfigService) {`, `constructor(private readonly config: ConfigService, @Optional() private readonly clips?: ExerciseClips) {`],
];
const BREAKS: Record<string, Edit[]> = {
  '00 nothing undone': [],
  '01 the link in getExerciseById': [
    ...WITH_CLIPS,
    [LIBRARY, `if (row) return row;`, `if (row) { const link = await this.clips?.linkFor(row.id); return link ? { ...row, video_url: link, video_provider: 'own' } : row; }`],
    [CONTROLLER, LINKED, `const link = null;`],
  ],
  '02 no limit of time': [
    [CLIPS, `return within(LOOK_MS, this.look(`, `return ((_ms: number, work: Promise<string | null>, _late: null) => work)(LOOK_MS, this.look(`],
    [CLIPS, `await within(WAIT_MS, this.reading, undefined)`, `await this.reading`],
  ],
  '03 no limit for the whole look': [
    [CLIPS, `return within(LOOK_MS, this.look(`, `return ((_ms: number, work: Promise<string | null>, _late: null) => work)(LOOK_MS, this.look(`],
  ],
  '04 a caller waits for the read to the end of the whole look': [[CLIPS, `within(WAIT_MS, `, `within(LOOK_MS, `]],
  '05 one read for each caller': [
    [CLIPS, `if (!this.reading && Date.now() >= this.nextRead)`, `if (Date.now() >= this.nextRead)`],
  ],
  '06 an open address in place of a signed one': [
    [CLIPS, `await this.bucket().createSignedUrl(file, LINK_SECONDS);`, `{ data: { signedUrl: this.bucket().getPublicUrl(file).data.publicUrl }, error: null };`],
  ],
  '07 the link in the search answer': [
    ...WITH_CLIPS,
    [LIBRARY, `const next = offset + limit;`, `for (const [i, e] of items.entries()) { const link = await this.clips?.linkFor(e.id); if (link) items[i] = { ...e, video_url: link, video_provider: 'own' }; }\n    const next = offset + limit;`],
  ],
  '08 a link for ten hours': [[CLIPS, `const LINK_SECONDS = 60 * 60;`, `const LINK_SECONDS = 600 * 60;`]],
  '09 only the first page': [[CLIPS, `if (data.length < PAGE) return names;`, `return names;`]],
  '10 the list is never read again': [[CLIPS, `this.nextRead = started + FRESH_MS;`, `this.nextRead = Infinity;`]],
  '11 the list is read for each caller in turn': [[CLIPS, `this.nextRead = started + FRESH_MS;`, `this.nextRead = 0;`]],
  '12 a failed read is tried again at once': [[CLIPS, `this.nextRead = Date.now() + RETRY_MS;`, ``]],
  '13 a failed read empties the list': [[CLIPS, `stop.abort();`, `stop.abort();\n      this.files = new Set();`]],
  '14 no word in the log': [[CLIPS, 'this.logger.warn(`exercise clips: the files were not read (${describeFailure(err)})`);', ``]],
  '15 the log says what the storage said': [[CLIPS, 'not read (${describeFailure(err)})', 'not read (${(err as Error).message})']],
  '16 a read that never ends holds the place for ever': [
    [CLIPS, `await within(READ_MS, this.names(stop.signal), null)`, `await this.names(stop.signal)`],
  ],
  '17 a read ends with its caller': [[CLIPS, `const READ_MS = 10_000;`, `const READ_MS = 1_000;`]],
  '18 a failed link breaks the page': [
    [CLIPS, `a file got no link (\${describeFailure(err)})\`);\n      return null;`, `a file got no link (\${describeFailure(err)})\`);\n      throw err;`],
  ],
  '19 the file goes before a Mux video': [
    [CATALOG, `if (detail.playbackUrl) return detail;\n    return { ...detail, playbackUrl: (await this.clips?.linkFor(row.source_ref)) ?? null };`, `return { ...detail, playbackUrl: (await this.clips?.linkFor(row.source_ref)) ?? detail.playbackUrl };`],
  ],
  '20 the catalog asks with its own id': [[CATALOG, `linkFor(row.source_ref)`, `linkFor(row.id)`]],
  '21 everybody sees a signed Mux video': [[CATALOG, `caller ? await this.canMintForRow(row, caller) : true`, `true`]],
  '22 any id at all is looked for': [
    [CLIPS, `const row = id ? findSeedById(id) : null;`, `const row = id ? { id: id.startsWith('seed:') ? id : \`seed:\${id}\` } : null;`],
  ],
  '23 the catalog module does not have the class': [
    [MODULE, `imports: [VideoModule, ExerciseLibraryModule],`, `imports: [VideoModule],`],
  ],
  '24 the provider is not named': [[CONTROLLER, `, video_provider: 'own'`, ``]],
  '25 the command counts hidden files': [[COMMAND, `.filter((file) => !file.startsWith('.'))`, ``]],
  '27 a closed day still opens the signed Mux video': [
    [CATALOG, `snapshot: { isNot: null }, ...notClosed }`, `snapshot: { isNot: null } }`],
  ],
  '28 with no clip the Mux link comes back': [
    [CATALOG, `(await this.clips?.linkFor(row.source_ref)) ?? null };`, `(await this.clips?.linkFor(row.source_ref)) ?? this.toDetailDto(row, true).playbackUrl };`],
  ],
  '29 the Mux link stands in for the clip': [
    [CATALOG, `playbackUrl: (await this.clips?.linkFor(row.source_ref)) ?? null };`, `playbackUrl: (await this.clips?.linkFor(row.source_ref)) ? this.toDetailDto(row, true).playbackUrl : null };`],
  ],
  '26 the command does not look at letter case': [[COMMAND, `!clips.has(file)`, `!clips.has(file.toLowerCase())`]],
};

type Case = { title: string; status: string; failureMessages: string[] };
type Result = { cases: Case[]; note: string };
const ROOT = resolve(__dirname, '..');
const COPIED = ['src', 'scripts', 'test/jest.setup.ts', 'test/__mocks__', 'test/exercise-clips.spec.ts'];
const FILES = ['package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js'];

/** A copy of its own for each break, so that three can run at once and none touches the tree. */
async function run(edits: Edit[]): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), 'break-'));
  try {
    for (const path of [...COPIED, ...FILES]) cpSync(join(ROOT, path), join(dir, path), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
    for (const [file, from, to] of edits) {
      const now = readFileSync(join(dir, file), 'utf8');
      if (now.split(from).length !== 2) return { cases: [], note: `NOT ONE PLACE ${file}: ${from}` };
      writeFileSync(join(dir, file), now.replace(from, () => to));
    }
    const said = await new Promise<string>((done) => {
      const args = ['--ci', '--runInBand', '--json', '--outputFile=out.json', 'test/exercise-clips.spec.ts'];
      const child = spawn(process.execPath, [join(ROOT, 'node_modules/jest/bin/jest.js'), ...args], { cwd: dir, timeout: 240_000 });
      let text = '';
      child.stderr.on('data', (part) => (text += part));
      child.stdout.resume();
      child.on('close', () => done(text));
    });
    try {
      const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
      const cases = out.testResults.flatMap((r: any) => r.assertionResults) as Case[];
      return { cases, note: cases.length ? '' : `NOT LOADED ${said.slice(0, 600)}` };
    } catch {
      return { cases: [], note: `NO RESULT ${said.slice(-600)}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const AGAIN = /^(00|19|20|21|27|28|29) /;
describe('each part undone alone', () => {
  const results = new Map<string, Result>();
  beforeAll(async () => {
    const waiting = Object.entries(BREAKS).filter(([name]) => AGAIN.test(name));
    const lane = async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const [name, edits] = next;
        const result = await run(edits);
        results.set(name, result);
        const red = result.cases.filter((c) => c.status === 'failed');
        const lines = red.map((c) => `● ${name.slice(0, 2)}   ${c.title}\n`).join('');
        process.stdout.write(`\n● BREAK ${name}: ${red.length} of ${result.cases.length} red ${result.note}\n${lines}`);
      }
    };
    await Promise.all([lane(), lane(), lane()]);
  }, 20 * 60_000);

  it.each(Object.entries(BREAKS).filter(([name]) => AGAIN.test(name)))('%s', (name, edits) => {
    const { cases, note } = results.get(name)!;
    expect(note).toBe('');
    expect(cases.length).toBeGreaterThan(30);
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (edits.length === 0) expect(red).toEqual([]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
