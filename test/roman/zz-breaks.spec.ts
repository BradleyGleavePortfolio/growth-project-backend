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
  ['01 client version v5', C, "PROMPT_VERSION = 'roman-client-v6'", "PROMPT_VERSION = 'roman-client-v5'"],
  ['02 a place leaves the client list', C, "  'Update card',\n", ''],
  ['03 old name, client identity', C, 'assistant in TGP Fitness', 'assistant in The Growth Project'],
  ['04 map: heading gone', C, '## Where things are in the app\n', ''],
  ['05 map: the bar', C, line('- The bar at the bottom'), ''],
  ['06 map: Train and Food', C, line('- Train: the workout'), ''],
  ['07 map: Calendar', C, line('- Calendar: Book a session'), ''],
  ['08 map: write to the coach', C, line('- Write to the coach'), ''],
  ['09 map: Your plans', C, line('- You, then Your plans'), ''],
  ['10 map: You', C, line('- You: Macro targets'), ''],
  ['11 map: Settings', C, line('- You, then Settings'), ''],
  ['12 map: last rule', C, line('- Name a place in these words'), ''],
  ['13 map: a place that is not there', C, 'Meal plan, Grocery list', 'Meal plan, Recipes, Grocery list'],
  ['14 bookings to the Sessions screen', C, 'to Calendar or to the coach', 'to the Sessions screen or the coach'],
  ['15 targets from Messages', C, 'can change them, and that the message button is on Home', 'can adjust them from Messages'],
  ['16 fixed reply from Messages', K, 'can set them. The button to write to ${coach} is on Home.', 'can set them from Messages.'],
  ['17 old name, voice contract', P, 'persona of TGP Fitness', 'persona of The Growth Project (TGP)'],
  ['18 a place leaves the coach list', P, "  'Time off',\n", ''],
  ['19 hello rule gone', P, line("        'When the coach only says hello"), ''],
  ['20 coach map gone', P, line('        "Where things are in the coach app'), ''],
  ['21 coach last rule gone', P, line("        'Name a place in these words"), ''],
  ['22 coach version v1', P, "ROMAN_COACH_PROMPT_VERSION = 'roman-coach-v2'", "ROMAN_COACH_PROMPT_VERSION = 'roman-coach-v1'"],
  ['23 a cannot-see sentence reworded', P, 'Never guess how a client is doing.', 'Do not guess how a client is doing.'],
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
