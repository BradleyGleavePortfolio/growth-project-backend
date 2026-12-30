// review probe only, never merged: the two compile steps of build-and-test, on CI's own Node line
import { spawnSync } from 'child_process';
import { readdirSync } from 'fs';
import { join, resolve } from 'path';

const ROOT = resolve(__dirname, '..', '..');
const CACHE = '/opt/hostedtoolcache/node';
const v22 = readdirSync(CACHE).filter((v) => v.startsWith('22.'))[0];
const node = join(CACHE, v22, 'x64', 'bin', 'node');

function run(label: string, args: string[], nodeOptions?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_OPTIONS;
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  const t0 = Date.now();
  const r = spawnSync(node, ['-r', './.lo-tmp/peak.js', ...args], { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 28 });
  const text = `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => /PROBE|Memory used|Files:|error TS|FATAL|Error/.test(l)).slice(0, 20);
  process.stdout.write(`\nLOPROBE ${label} status=${r.status} signal=${r.signal} seconds=${Math.round((Date.now() - t0) / 1000)}\n${text.map((l) => `LOPROBE   ${l.trim()}`).join('\n')}\n`);
  return r.status;
}

test('build step: nest build with no limit set, as ci.yml runs it', () => {
  expect(run('nest build', ['node_modules/@nestjs/cli/bin/nest.js', 'build'])).toBe(0);
}, 600000);

test('type check at 11000', () => {
  expect(run('tsc 11000', ['node_modules/typescript/bin/tsc', '--noEmit', '--extendedDiagnostics'], '--max-old-space-size=11000')).toBe(0);
}, 600000);
