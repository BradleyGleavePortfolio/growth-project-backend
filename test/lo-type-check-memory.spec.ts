// A seat's measurement on a throwaway branch: how much memory the whole type check takes. Never merged.
import { spawnSync } from 'child_process';

const run = (cmd: string, args: string[], heap?: number) => {
  const env = { ...process.env, NODE_OPTIONS: heap ? `--max-old-space-size=${heap}` : '' };
  const r = spawnSync(cmd, args, { encoding: 'utf8', env, maxBuffer: 1 << 28 });
  return { status: r.status, signal: r.signal, out: `${r.stdout}\n${r.stderr}` };
};
const tsc = (what: string, heap: number) => {
  const t0 = Date.now();
  const r = run('npx', ['tsc', '--noEmit', '--extendedDiagnostics'], heap);
  const wanted = /^(Files|Types|Instantiations|Memory used|Check time|Total time|Lines of TypeScript|Lines of Definitions|Identifiers|Symbols)/;
  const said = r.out.split('\n').filter((l) => wanted.test(l) || /error TS|FATAL/.test(l)).slice(0, 25);
  process.stdout.write(`LO-MEASURE ${what} heap=${heap} status=${r.status} signal=${r.signal} seconds=${Math.round((Date.now() - t0) / 1000)}\n${said.map((l) => `LO-MEASURE   ${l}`).join('\n')}\n`);
  return r.status;
};

jest.setTimeout(22 * 60_000);
it('measures the whole type check', () => {
  tsc('head 2507e75a', 6144);
  tsc('head 2507e75a', 11000);
  expect(run('git', ['apply', 'lo-reverse.patch']).status).toBe(0);
  expect(run('npx', ['prisma', 'generate']).status).toBe(0);
  tsc('below e694f407', 11000);
});
