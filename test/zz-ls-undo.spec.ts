// Throwaway of review seat LS: undoes one part at a time and lists what turns red. Never merge.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const L = 'src/scheduling/scheduling-session-lifecycle.service.ts';
const V = 'src/scheduling/scheduling-session.view.ts';
const UNIT: Array<[string, string, Array<[string, string]>]> = [
  ['as it is', L, [['        start_at: { gte: start_at },\n', '        start_at: { gte: start_at }, \n']]],
  ['the fix of C1', L, [['        start_at: { gte: start_at },\n', '        OR: [{ id }, { start_at: { gte: start_at, gt: new Date() } }],\n']]],
  ['7 and 8 undone', L, [['      if (!own) throw stateChanged();\n', ''], ['      if (current?.status !== existing.status) throw stateChanged();\n', '      if (!current) throw stateChanged();\n']]],
];
void V;
const out: string[] = [];
it.each(UNIT)('undo: %s', (name, file, pairs) => {
  const was = readFileSync(file, 'utf8');
  let now = was;
  for (const [a, b] of pairs) {
    if (now.split(a).length !== 2) throw new Error(`UNDO ${name}: not found once: ${a}`);
    now = now.replace(a, () => b);
  }
  writeFileSync(file, now);
  try {
    const r = spawnSync('npx', ['jest', 'test/session-series.spec.ts', 'test/zz-ls-cases.spec.ts', '--silent', '--forceExit'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const text = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● /.test(l)).map((l) => l.trim()))];
    const ts = text.split('\n').filter((l) => /error.*TS\d+|Tests:/.test(l)).slice(0, 3);
    out.push(`LSU ${name}: ${red.length} red\n${[...red.slice(0, 8), ...ts].map((l) => `   LSU> ${l}`).join('\n')}`);
  } finally {
    writeFileSync(file, was);
  }
}, 300_000);
afterAll(() => console.log(out.join('\n')));
