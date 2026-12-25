// @ts-nocheck
// Throwaway, never merged: LS seat, own breaks.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
jest.setTimeout(300_000);
const RULE = 'src/check-ins/soreness.ts';
const SVC = 'src/check-ins/check-ins.service.ts';
const ROMAN = 'src/roman/context/roman-client-context.service.ts';
const TL = 'src/roman/memory/roman-timeline.reader.ts';
const WK = 'src/ai/context/workout-context.service.ts';
const OLDER = 'src/ai/client-ai-context.service.ts';
const NEW = 'src/check-ins/zz-new.ts';
type Swap = [file: string, from: string, to: string];
const GUARD = 'test/soreness-unasked.spec.ts';
const FIX: Swap = [GUARD, 'WHOLE.test(n.expression.getText())', "WHOLE.test(n.expression.getText().replace(/\s+/g, ''))"];
const B: Array<[string, Swap[]]> = [
  ['L1 coach list forgets the Weigh-ins switch', [[SVC, 'checkInForApp(weightIfShared(row, weighIns))', 'checkInForApp(row)']]],
  ['L2 coach timeline forgets the Weigh-ins switch', [['src/coach/coach.service.ts', 'checkInForApp(weightIfShared(c, flags.bodyMetrics))', 'checkInForApp(c)']]],
  ['F0 the guard with the small fix, nothing new (must stay GREEN)', [FIX]],
  ['F1 the guard with the small fix, a new file as the formatter writes it', [FIX, [NEW, '', "export const all = (p: any) =>\n  p.checkIn\n    .findMany({ where: {}, orderBy: { date: 'desc' }, take: 7 })\n    .catch(() => []);\n"]]],
];
const SPECS = ['test/soreness-unasked.spec.ts', 'test/c8s-weigh-ins-coach-reads.spec.ts', 'test/coach-consent-gating.spec.ts', 'test/weightwall-coach-weight.spec.ts', 'test/coach-sharing-coach-reads.spec.ts'];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...SPECS], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const red = [...new Set([...out.matchAll(/^ {2}● (.*)$/gm)].map((m) => m[1]))];
  return { code: r.status, red, tests: /^Tests:.*$/m.exec(out)?.[0] ?? 'no result' };
};
let sound = false;
it('NONE', () => {
  const r = run();
  sound = r.code === 0;
  expect(`${r.code} ${r.tests}`).toMatch(/^0 /);
});
it.each(B)('%s', (_name, swaps) => {
  if (!sound) throw new Error('not green with nothing undone');
  const was = new Map<string, string | null>();
  try {
    for (const [file, from, to] of swaps) {
      if (from === '') { was.set(file, null); writeFileSync(file, to); continue; }
      const s = readFileSync(file, 'utf8');
      if (!was.has(file)) was.set(file, s);
      if (s.split(from).length !== 2) throw new Error(`${file}: ${s.split(from).length - 1} times: ${from}`);
      writeFileSync(file, s.replace(from, () => to));
    }
    const r = run();
    // A break that stays green fails here, so the lane names it.
    process.stdout.write(`● BREAK ${_name} | ${r.tests} | ${r.red.slice(0, 2).join(' ;; ')}\n`);
    if (_name.startsWith('F0')) expect(r.code).toBe(0); else expect(r.code).not.toBe(0);
  } finally {
    for (const [file, s] of was) if (s === null) rmSync(file); else writeFileSync(file, s);
  }
});
