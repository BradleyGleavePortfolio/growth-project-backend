// Throwaway: undoes each changed line alone and runs the specs on it. Never committed.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const C = 'src/roman/guardrails/roman-guardrail.contract.ts';
const P = 'src/roman/roman.prompts.ts';
const K = 'src/roman/guardrails/roman-post-check.ts';
const SPECS = [
  'test/roman/roman-app-map.spec.ts',
  'test/roman/roman.prompts.spec.ts',
  'test/roman/roman-guardrails.spec.ts',
  'test/roman/roman-launch-hardening.spec.ts',
  'test/roman/eval/roman-golden.eval.spec.ts',
  'test/crisis-router-gym-talk-125.spec.ts',
];
type Break = [string, string, RegExp | string, string];
const line = (start: string): RegExp =>
  new RegExp(`^${start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*\\n`, 'm');
const BREAKS: Break[] = [
  ['00 nothing undone', C, 'roman-client-v6', 'roman-client-v6'],
  ['06 map: Train and Food', C, line('- Train: the workout'), ''],
  ['08 map: write to the coach', C, line('- Write to the coach'), ''],
];

const out: string[] = [];
afterAll(() => {
  // The lane shows lines that start with "Tests:"; so each row does.
  process.stdout.write(`\n${out.map((l) => `Tests: BREAK ${l}`).join('\n')}\n`);
});

describe('each changed line undone alone', () => {
  it.each(BREAKS)('%s', (name, file, from, to) => {
    const before = readFileSync(file, 'utf8');
    const after = before.replace(from, () => to);
    if (name.startsWith('00')) expect(after).toBe(before);
    else expect(after).not.toBe(before);
    try {
      writeFileSync(file, after);
      spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/b.json', ...SPECS], {
        encoding: 'utf8',
        maxBuffer: 1 << 28,
      });
      const r = JSON.parse(readFileSync('/tmp/b.json', 'utf8'));
      const red: string[] = r.testResults.flatMap(
        (s: { assertionResults: { status: string; title: string }[] }) =>
          s.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title),
      );
      out.push(`${name} | ${r.numFailedTests} of ${r.numTotalTests} | ${red[0] ?? '-'}`);
      if (name.startsWith('00')) expect(r.numFailedTests).toBe(0);
      else expect(r.numFailedTests).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, before);
    }
  }, 180000);
});
