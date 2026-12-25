import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const AD = 'src/ai/adapters/anthropic.adapter.ts';
const SV = 'src/ai/coach/coach-ai.service.ts';
const PR = 'src/ai/prompts/workout-program.prompt.ts';
const SF = 'src/ai/gateway/workout-builder/training-substitutions.ts';
const BREAKS: Array<[string, string, string, string]> = [
  ['limit back to 4096', SV, 'maxTokens: programAnswerTokens(input.weeks, input.daysPerWeek),', 'maxTokens: 4096,'],
  ['roof 22000', PR, 'ANSWER_TOKENS_MAX = 21_000', 'ANSWER_TOKENS_MAX = 22_000'],
  ['no roof', PR, 'Math.min(ANSWER_TOKENS_MAX, ', 'Math.min(99_000, '],
  ['floor 1000', PR, 'ANSWER_TOKENS_MIN = 4_096', 'ANSWER_TOKENS_MIN = 1_000'],
  ['room for 2 rows', PR, '(50 + 8 * 100)', '(50 + 2 * 100)'],
  ['days forgotten', PR, 'weeks * daysPerWeek *', 'weeks *'],
  ['prompt: one line', PR, 'Write the JSON on one line, with no line breaks and no spaces between its parts.\n', ''],
  ['prompt: short notes', PR, 'Keep the notes of an exercise to 10 words or fewer, or null.\n', ''],
  ['version', PR, "version: 'v7'", "version: 'v6'"],
  ['reason not handed on', AD, 'resp.stop_reason ?? null', 'null'],
  ['first cut not said', AD, "if (first.stopReason === 'max_tokens' && opts.cutOffError) throw opts.cutOffError();", ''],
  ['second cut not said', AD, "if (repair.stopReason === 'max_tokens' && opts.cutOffError) throw opts.cutOffError();", ''],
  ['every broken first answer called cut', AD, "first.stopReason === 'max_tokens' && ", ''],
  ['every broken second answer called cut', AD, "repair.stopReason === 'max_tokens' && ", ''],
  ['service gives no cut-off error', SV, '        cutOffError: () => new UnprocessableEntityException(PROGRAM_TOO_LONG),\n', ''],
  ['code', SV, "'ai_program_too_long'", "'too_long'"],
  ['words', SV, 'Choose fewer weeks or fewer days a week, then generate again.', 'Try again.'],
  ['blank name kept', PR, "typeof name === 'string' && name.trim()", "typeof name === 'string'"],
  ['number kept', PR, "typeof name === 'string' && name.trim()", 'name != null && String(name).trim()'],
  ['own list not asked', PR, 'rowOf(id, undefined)?.name ?? UNNAMED_EXERCISE', 'UNNAMED_EXERCISE'],
  ['id as the last name', PR, 'rowOf(id, undefined)?.name ?? UNNAMED_EXERCISE', 'rowOf(id, undefined)?.name ?? id'],
  ['injury check reads Exercise', SF, 'row.name && row.name !== UNNAMED_EXERCISE', 'row.name'],
  ['swap note names the id', SF, 'Swapped from ${row.name}', 'Swapped from ${ex.name}'],
  ['left-out list names the id', SF, 'report.removed.push({ name: row.name', 'report.removed.push({ name: ex.name'],
];
it.each(BREAKS)('%s', (label, file, from, to) => {
  const whole = readFileSync(file, 'utf8');
  if (whole.split(from).length !== 2) throw new Error('found ' + (whole.split(from).length - 1) + ' times: ' + from);
  writeFileSync(file, whole.replace(from, () => to));
  try {
    const out = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/ai/ai-long-answer.spec.ts', 'test/ai/coach-ai-prompts.spec.ts'], { encoding: 'utf8' });
    const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● .+›/.test(l)).map((l) => l.trim()))];
    const count = /^Tests:.*$/m.exec(text)?.[0] ?? 'no count';
    process.stdout.write('##[error]BREAK ' + label + ': ' + count + ' | ' + red.map((l) => l.split('›').pop()?.trim().slice(0, 60)).join(' ; ').slice(0, 400) + '\n');
    expect(out.status).not.toBe(0);
    expect(red.length).toBeGreaterThan(0);
  } finally {
    writeFileSync(file, whole);
  }
}, 120_000);
