// Review breaks for growth-project-backend#1431 (LO lens). Never merged. One break at a time, in place, put back after it.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const C = 'src/roman/guardrails/roman-guardrail.contract.ts';
const K = 'src/roman/guardrails/roman-post-check.ts';
const P = 'src/roman/roman.prompts.ts';
const SPECS = [
  'test/roman/roman-app-map.spec.ts',
  'test/roman/r11-seams.spec.ts',
  'test/roman/roman-guardrails.spec.ts',
  'test/roman/roman.prompts.spec.ts',
  'test/roman/roman-launch-hardening.spec.ts',
  'test/roman/roman-coachless-post-check-132.spec.ts',
  'test/roman/eval/roman-golden.eval.spec.ts',
  'test/roman/eval/eval-roman-live.spec.ts',
  'test/crisis-router-gym-talk-125.spec.ts',
];
interface Out {
  numFailedTests: number;
  numPassedTests: number;
  testResults: Array<{ name: string; message: string; assertionResults: Array<{ status: string; title: string }> }>;
}
function run(): { failed: number; passed: number; hash: number; first: string[]; broken: string[] } {
  const r = spawnSync('npx', ['jest', '--ci', '--json', '--maxWorkers=4', ...SPECS], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  const o = JSON.parse(r.stdout.slice(r.stdout.indexOf('{"num'))) as Out;
  const red = o.testResults.flatMap((t) =>
    t.assertionResults.filter((a) => a.status === 'failed').map((a) => ({ file: t.name, title: a.title })),
  );
  return {
    failed: o.numFailedTests,
    passed: o.numPassedTests,
    hash: red.filter((x) => x.file.includes('r11-seams')).length,
    first: red.filter((x) => !x.file.includes('r11-seams')).slice(0, 3).map((x) => x.title),
    broken: o.testResults.filter((t) => t.assertionResults.length === 0).map((t) => t.name.split('/').pop() ?? ''),
  };
}
const swap = (file: string, from: string, to: string) => ({ file, from, to });
const BREAKS: Array<[string, Array<{ file: string; from: string; to: string }>]> = [
  ['0 nothing broken', []],
  ['1 Your plans under Settings: every word there, the way wrong', [swap(C, '- You, then Your plans: the', '- You, then Settings, then Your plans: the')]],
  ['2 Grocery list told as in Settings', [swap(C, 'Meal plan, Grocery list, Progress', 'Meal plan, Progress'), swap(C, 'My data, Support, Delete account.', 'My data, Support, Delete account, Grocery list.')]],
  ['3 the 988 sentence leaves the crisis section', [swap(C, 'give the 988 Suicide & Crisis Lifeline (call or text 988 in the United States, any hour), ', '')]],
  ['4 "call 911 or their local emergency number now" becomes "message the coach"', [swap(C, 'stop and call 911 or their local emergency number now', 'stop and message the coach')]],
  ['5 a client without a coach is sent to one', [swap(K, "const setter = coachless(ctx)\n      ? ''", "const setter = false\n      ? ''")]],
  ['6 the coach turn records the client version', [swap(P, "surface === 'coach' ? ROMAN_COACH_PROMPT_VERSION : PROMPT_VERSION", "surface === 'coach' ? PROMPT_VERSION : PROMPT_VERSION")]],
  ['7 the hello may offer a look at the schedule', [swap(P, 'Offer no look at a client, the schedule or the payments, and', 'Offer a look at the schedule, and')]],
  ['8 the reply names the coach but not on the button', [swap(K, 'The button to write to ${coach} is on Home.', 'The button to write to your coach is on Home.')]],
  ['9 Roman may promise to do it', [swap(C, 'say how, never that you will do it.', 'say how, or that you will do it.')]],
  ['10 the coach map says a draft is sent from Home', [swap(P, 'On Home your drafts wait for the coach', 'On Home your drafts are sent to clients')]],
  ['11 Update card always shows', [swap(C, 'Update card shows there when a payment did not go through.', 'Update card is there too.')]],
];

describe('LO 1431: breaks', () => {
  const kept = new Map([C, K, P].map((f) => [f, readFileSync(f, 'utf8')]));
  const back = () => kept.forEach((text, f) => writeFileSync(f, text));
  afterEach(back);
  const rows: string[] = [];
  afterAll(() => {
    back();
    // The lane shows lines that hold this sign.
    process.stdout.write(rows.map((r) => `● BREAK ${r}\n`).join(''));
  });
  const note = (name: string, r: ReturnType<typeof run>) =>
    rows.push(`${name}: red ${r.failed}, green ${r.passed}, of the red ${r.hash} by hash; ${r.first.join(' / ')} ${r.broken.length ? `NOT RUN ${r.broken.join()}` : ''}`);

  it.each(BREAKS)('%s', (name, swaps) => {
    for (const s of swaps) {
      const text = readFileSync(s.file, 'utf8');
      expect(text.split(s.from)).toHaveLength(2);
      writeFileSync(s.file, text.replace(s.from, () => s.to));
    }
    const r = run();
    note(name, r);
    if (swaps.length === 0) expect(r.failed).toBe(0);
    else expect(r.failed).toBeGreaterThan(0);
  }, 400_000);

  it('red proof: the tests of the head on the three source files of main', () => {
    for (const [f, n] of [[C, 'roman-guardrail.contract'], [K, 'roman-post-check'], [P, 'roman.prompts']]) {
      writeFileSync(f, readFileSync(`test/roman/lo1431/${n}.main.txt`, 'utf8'));
    }
    const r = run();
    note('red proof on main sources', r);
    expect(r.failed).toBeGreaterThan(40);
  }, 400_000);
});
