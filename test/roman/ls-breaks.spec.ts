// Throwaway (LS lens, 1431): breaks of the LS seat, each alone. Never merged.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const C = 'src/roman/guardrails/roman-guardrail.contract.ts';
const P = 'src/roman/roman.prompts.ts';
const K = 'src/roman/guardrails/roman-post-check.ts';
const SPECS = [
  'test/roman/roman-app-map.spec.ts', 'test/roman/roman.prompts.spec.ts', 'test/roman/roman-guardrails.spec.ts',
  'test/roman/r11-seams.spec.ts', 'test/roman/eval/roman-golden.eval.spec.ts', 'test/crisis-router-gym-talk-125.spec.ts',
];
const BREAKS: [string, string, string, string][] = [
  ['A a true place under a wrong tab', C, '- You: Macro targets', '- Food: Macro targets'],
  ['B Settings reached from Home', C, '- You, then Settings: password', '- Home, then Settings: password'],
  ['C the rule may book', C, 'You cannot open a page, book, move', 'You cannot open a page, move'],
  ['D a coach hears of the chat', C, '- Write to the coach: the message button on Home or in You.', '- Write to the coach: the message button on Home or in You. The coach is told of this chat.'],
  ['E the 988 line leaves the crisis section', C, 'give the 988 Suicide & Crisis Lifeline (call or text 988 in the United States, any hour), ', ''],
  ['F the coach is offered a look', P, 'Offer no look at a client, the schedule or the payments, and ask at most one question.', 'Offer a look at the clients.'],
  ['G Messages opens the wrong page', P, 'and Messages opens Community', 'and Messages opens Clients'],
  ['H a client without a coach gets the coach line', K, "const setter = coachless(ctx)\n      ? ''", "const setter = false\n      ? ''"],
  ['I a coach turn records the client version', P, "surface === 'coach' ? ROMAN_COACH_PROMPT_VERSION : PROMPT_VERSION", 'surface ? PROMPT_VERSION : PROMPT_VERSION'],
  ['J the coach map lands in the client prompt', P, "...(surface === 'client' ? [ROMAN_GUARDRAIL_CONTRACT] : []),", "...(surface === 'client' ? [ROMAN_GUARDRAIL_CONTRACT, surfaceFraming('coach')] : []),"],
];
const out: string[] = [];
afterAll(() => {
  process.stdout.write(`\n${out.map((l) => `Tests: BREAK ${l}`).join('\n')}\n`);
});
const run = (specs: string[]) => {
  spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/ls-b.json', ...specs], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const r = JSON.parse(readFileSync('/tmp/ls-b.json', 'utf8'));
  const red: string[] = r.testResults.flatMap((s: { name: string; message: string; assertionResults: { status: string; title: string }[] }) =>
    s.assertionResults.length === 0
      ? [`SUITE ${s.name.split('/').pop()} ${s.message.slice(0, 120).replace(/\s+/g, ' ')}`]
      : s.assertionResults.filter((a) => a.status === 'failed').map((a) => `${s.name.split('/').pop()}: ${a.title}`),
  );
  return { red, total: r.numTotalTests as number, failed: r.numFailedTests as number };
};
describe('each alone', () => {
  it.each(BREAKS)('%s', (name, file, from, to) => {
    const before = readFileSync(file, 'utf8');
    expect(before.split(from)).toHaveLength(2);
    try {
      writeFileSync(file, before.replace(from, () => to));
      const { red, total } = run(SPECS);
      const named = red.filter((t) => !t.startsWith('r11-seams'));
      out.push(`${name} | ${red.length} of ${total} red, ${named.length} without the hashes | ${named[0] ?? red[0] ?? '-'}`);
      expect(red.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, before);
    }
  }, 180000);
});
describe('joined with 1427 and 1432', () => {
  it('the specs of all three on the joined file', () => {
    const before = readFileSync(K, 'utf8');
    const held = 'test/roman/roman-held-burn-post-check.spec.ts';
    const heldBefore = existsSync(held) ? readFileSync(held, 'utf8') : null;
    const words = 'test/roman/roman-burn-words-post-check.spec.ts';
    try {
      writeFileSync(K, readFileSync('test/roman/ls-joined-post-check.txt', 'utf8'));
      writeFileSync(held, readFileSync('test/roman/ls-joined-held-burn.txt', 'utf8'));
      writeFileSync(words, readFileSync('test/roman/ls-joined-burn-words.txt', 'utf8'));
      const { red, total } = run([...SPECS, held, words, 'test/roman/ls-attack.spec.ts']);
      out.push(`joined | ${red.length} of ${total} red | ${red.slice(0, 3).join(' ; ') || '-'}`);
      expect(red).toEqual([]);
    } finally {
      writeFileSync(K, before);
      if (heldBefore !== null) writeFileSync(held, heldBefore);
      unlinkSync(words);
    }
  }, 300000);
});
