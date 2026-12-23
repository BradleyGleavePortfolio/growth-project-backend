// @ts-nocheck
/** Review of #1376: the types of src in the merged tree (the lane's own check of src and all tests ran out of memory). */
import { spawnSync } from 'child_process';

it('src of the merged tree has no type error', () => {
  const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=6144' };
  const run = spawnSync('npx', ['tsc', '-p', 'tsconfig.build.json', '--noEmit'], { encoding: 'utf8', env, maxBuffer: 1 << 28 });
  // eslint-disable-next-line no-console
  console.log(`LS-T exit ${run.status} signal ${run.signal}\n${run.stdout.slice(0, 3000)}${run.stderr.slice(0, 500)}`);
  expect([run.status, run.stdout.trim()]).toEqual([0, '']);
}, 600_000);
