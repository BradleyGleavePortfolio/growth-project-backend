/** Round 3 notes of a review seat, not for the pull request: one encoder thread, its cost, and the keys. */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { delimiter, join } from 'node:path';
import { check, sumOf, videoOf } from '../../scripts/clips/check';
import { SELLERS, wanted } from '../../scripts/clips/clip-map';
import { fetchFilms } from '../../scripts/clips/fetch';
import { prepare } from '../../scripts/clips/prepare';
import { reason } from '../../scripts/clips/run';
import { remove } from '../../scripts/clips/upload';
import { KEY, newFolder, Storage } from './stand-ins';

jest.setTimeout(900_000);
const note = (...w: unknown[]) => void process.stderr.write(`LS3| ${w.join(' ')}\n`);
const ROOT = join(__dirname, '../..');
const quiet = () => undefined;
const { first } = SELLERS;

beforeAll(() => {
  if (process.env.GITHUB_ACTIONS && spawnSync('ffmpeg', ['-version']).status !== 0) {
    execFileSync('sudo', ['apt-get', 'update', '-qq'], { stdio: 'ignore' });
    execFileSync('sudo', ['apt-get', 'install', '-y', '-qq', 'ffmpeg'], { stdio: 'ignore' });
  }
  note(execFileSync('ffmpeg', ['-version']).toString().split('\n')[0].slice(0, 40), '|', cpus().length, 'x', cpus()[0].model);
});

const make = (path: string, input: string[], more: string[] = []) => {
  mkdirSync(join(path, '..'), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', ...input, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ...more, path]);
  return path;
};
const busy = (path: string, s = 6, rate = 30) => make(path, [`testsrc2=size=1920x1080:rate=${rate}:duration=${s},noise=alls=20:allf=t`]);
const plain = (path: string, s = 8, size = '1920x1080', rate = 30) => make(path, [`testsrc2=size=${size}:rate=${rate}:duration=${s}`]);

/** The folder of an ffmpeg that is the real one with other words: `one` replaces "-threads 1", `last` goes before the output. */
function other({ threads = '-threads 1', start = '', last = '' }): string {
  const real = execFileSync('bash', ['-c', 'command -v ffmpeg']).toString().trim();
  const dir = newFolder();
  writeFileSync(join(dir, 'ffmpeg'), `#!/bin/bash
out=(); enc=
for a in "$@"; do [ "$a" = libx264 ] && enc=1; done
while [ $# -gt 0 ]; do
  if [ "$1" = -threads ] && [ "$2" = 1 ]; then out+=(${threads}); shift 2; continue; fi
  if [ $# -eq 1 ] && [ -n "$enc" ]; then out+=(${last}); fi
  out+=("$1"); shift
done
exec ${real} ${start} "\${out[@]}"
`);
  chmodSync(join(dir, 'ffmpeg'), 0o755);
  return dir;
}
/** The real tool as the workflow starts it, with this ffmpeg. */
const tool = (from: string, which: string, dir = '', more: string[] = []) => {
  const to = join(newFolder(), 'ready');
  const PATH = `${dir ? dir + delimiter : ''}${process.env.PATH}`;
  const words = ['--no-install', 'ts-node', '-T', 'scripts/clips/prepare.ts', from, to, '--only', which];
  execFileSync(more[0] ?? 'npx', more[0] ? [...more.slice(1), 'npx', ...words] : words, { cwd: ROOT, env: { ...process.env, PATH } });
  return to;
};
const sum = (to: string, id = 'push-003') => sumOf(join(to, `${id}.mp4`)).slice(0, 8);

describe('the check sum', () => {
  it('one thread: the same in eight runs, on one core, on all, and beside other work', async () => {
    const from = newFolder(); busy(join(from, 'push-up.mp4')); plain(join(from, 'front-plank.mp4'));
    const got: string[] = [];
    const load: ReturnType<typeof spawn>[] = [];
    for (let i = 0; i < 8; i += 1) {
      if (i === 4) for (let k = 0; k < cpus().length; k += 1) load.push(spawn('node', ['-e', 'const t=Date.now();while(Date.now()-t<120000);']));
      const to = tool(from, 'push-003,core-001', '', i === 1 ? ['taskset', '-c', '0'] : i === 2 ? ['taskset', '-c', '0,1'] : []);
      got.push(`${sum(to)}+${sum(to, 'core-001')}`);
      if (i === 0) note('busy film', JSON.stringify(await videoOf(join(to, 'push-003.mp4'))), 'kbit/s', Math.round((statSync(join(to, 'push-003.mp4')).size * 8) / 6000));
    }
    load.forEach((p) => p.kill());
    note('ONE THREAD', got.join(' '));
    expect(new Set(got).size).toBe(1);
  });
  it('four threads and as many as it likes: what they gave', () => {
    const from = newFolder(); busy(join(from, 'push-up.mp4')); plain(join(from, 'front-plank.mp4'));
    for (const [name, threads] of [['FOUR', '-threads 4'], ['AUTO', '']]) {
      const dir = other({ threads });
      const got = [0, 1, 2, 3].map(() => { const to = tool(from, 'push-003,core-001', dir); return [sum(to), sum(to, 'core-001')]; });
      note(name, 'busy', got.map((g) => g[0]).join(' '), '| plain', got.map((g) => g[1]).join(' '));
    }
  });
  it('one thread on machines of another kind', () => {
    const from = newFolder(); busy(join(from, 'push-up.mp4'), 3); plain(join(from, 'front-plank.mp4'), 3);
    make(join(from, 'pull-ups.mp4'), ['testsrc2=size=2560x1440:rate=60:duration=3'], ['-pix_fmt', 'yuv444p']);
    const which = 'push-003,core-001,pull-001'; const all: string[] = [];
    for (const [name, how] of Object.entries({
      'as it is': {}, 'no avx512': { start: '-cpuflags -avx512icl-avx512', last: '-x264-params asm=avx2' },
      'no avx2': { start: '-cpuflags -avx512icl-avx512-avx2', last: '-x264-params asm=avx' },
      'sse4.2': { start: '-cpuflags sse4.2+sse4.1+ssse3+sse3+sse2+sse+mmxext+mmx', last: '-x264-params asm=sse4.2' },
      'scaler only, no avx512': { start: '-cpuflags -avx512icl-avx512' },
    })) {
      let said = '';
      try { const to = tool(from, which, other(how)); said = ['push-003', 'core-001', 'pull-001'].map((id) => sum(to, id)).join(' '); } catch (e) { said = `failed ${(e as Error).message.slice(0, 200)}`; }
      note('KIND', name, '=>', said); all.push(said);
    }
    note('KINDS that differ', new Set(all).size);
  });
});

describe('the time', () => {
  const names = Object.entries(first.same).filter(([, f], i, a) => a.findIndex(([, g]) => g === f) === i).slice(0, 24);
  const lap = async (what: string, films: [string, string][], from: string, seconds: number, threads: string) => {
    const dir = threads === '-threads 1' ? '' : other({ threads });
    let t = Date.now(); const to = tool(from, films.map(([id]) => id).join(','), dir); const made = (Date.now() - t) / 1000;
    t = Date.now(); const said: string[] = []; await check(to, (l) => void said.push(l)); const seen = (Date.now() - t) / 1000;
    note('TIME', what, threads || 'auto', '| films', readdirSync(to).filter((f) => f.endsWith('.mp4')).length, 'film seconds', seconds, '| make', made.toFixed(1), 's, check', seen.toFixed(1), 's | for 246 films of 1810 s in all, minutes:', ((made + seen) * (1810 / seconds) / 60).toFixed(1), '|', said.at(-1));
  };
  it.each<[string, number, number, (p: string, s: number) => string]>([
    ['24 films 1080p 8 s', 24, 8, (p, s) => plain(p, s)],
    ['6 busy 1080p60 16 s', 6, 16, (p, s) => busy(p, s, 60)],
    ['6 films 4K 60 8 s', 6, 8, (p, s) => plain(p, s, '3840x2160', 60)],
  ])('%s', async (what, n, s, how) => {
    const from = newFolder(); const films = names.slice(0, n);
    const one = how(join(newFolder(), 'x.mp4'), s);
    for (const [, film] of films) copyFileSync(one, join(from, `${film}.mp4`));
    for (const threads of ['-threads 1', '']) await lap(what, films, from, n * s, threads);
  });
});

describe('the key', () => {
  const storage = new Storage();
  beforeEach(() => storage.start());
  afterEach(async () => { jest.restoreAllMocks(); delete process.env.CLIPS_SOURCE_LINKS; await storage.stop(); });
  const PART = 'PRIVATEPART';
  const old = `eyJhbGciOiJ${PART}1.eyJ${PART}2.${PART}3`;
  const ask = (look: boolean) => ({ seller: first, look, ...wanted(first, 'push-003') });
  it.each<[string, string]>([
    ['old', old], ['old, line break behind', `${old}\n`], ['old, space before', ` ${old}`], ['old, line break before', `\n${old}`], ['old in quotes', `"${old}"`],
    ['old with its name', `service_role: ${old}`], ['old with Bearer', `Bearer ${old}`], ['old and new in two lines', `${old}\nsb_secret_${PART}`], ['new and old in two lines', `sb_secret_${PART}\n${old}`],
    ['publishable', `sb_publishable_${PART}`], ['new, cut', `sb_secret_${PART}`], ['a dash in place of a key', '-'], ['the right one, line break behind', `${KEY}\n`], ['stars copied', `sb_secret_${PART}\u2022\u2022\u2022\u2022`],
  ])('%s', async (name, key) => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = key;
    const spy = jest.spyOn(global, 'fetch'); const out: string[] = [];
    const print = (l: string) => void out.push(l);
    const more = [jest.spyOn(process.stdout, 'write'), jest.spyOn(process.stderr, 'write')].map((s) => s.mockImplementation((x) => { out.push(String(x)); return true; }));
    const says: string[] = [];
    for (const go of [() => fetchFilms(newFolder(), ask(true), print), () => fetchFilms(newFolder(), ask(false), print), () => remove(['push-003'], print)])
      says.push(await go().then(() => 'done', reason));
    more.forEach((s) => s.mockRestore());
    const all = [...out, ...says].join('\n');
    note('KEY', name, '| asked', spy.mock.calls.length, '|', [...new Set(says)].join(' || '));
    expect(all).not.toMatch(/PRIVATE|eyJ|sb_secret_P|sb_publishable|the-key/);
  });
  it('the steps of the workflow with an old key', async () => {
    const yml = readFileSync(join(ROOT, '.github/workflows/clips-load.yml'), 'utf8');
    const step = (n: string) => { const f = yml.indexOf(`- name: ${n}`); const r = yml.indexOf('run: |', f); const e = yml.indexOf('\n\n', r); return yml.slice(r + 6, e < 0 ? undefined : e).replace(/^ {10}/gm, ''); };
    const temp = newFolder(); const sums = join(temp, 's.md');
    const go = (n: string, env: Record<string, string>) => new Promise<string>((done) => {
      execFile('bash', ['-c', step(n)], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_ACTIONS: 'true', RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: sums, SUPABASE_URL: storage.address, SUPABASE_SERVICE_ROLE_KEY: old, ...env } as NodeJS.ProcessEnv }, (err, o, e) => done(`[exit ${err ? (err as { code?: number }).code : 0}] ${o}${e}`));
    });
    const log = [await go('Look through the bought films', { DO: 'look', ONLY: 'house' }), await go('Look through the bought films', { DO: 'load', ONLY: 'house', CLIPS_SOURCE_LINKS: 'https://films.invalid/PRIVATELINK' }),
      await go('Look through the bought films', { DO: 'look', ONLY: 'house', CLIPS_SOURCE_LINKS: 'https://films.invalid/PRIVATELINK' }), await go('Take clips out', { ONLY: 'push-003' })].join('\n');
    note('STEPS\n' + log);
    expect(log + (existsSync(sums) ? readFileSync(sums, 'utf8') : '')).not.toMatch(/PRIVATE|eyJ/);
  });
});
void prepare; void quiet;
