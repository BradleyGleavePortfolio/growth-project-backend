import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const AD = 'src/ai/adapters/anthropic.adapter.ts';
const SV = 'src/ai/coach/coach-ai.service.ts';
const EG = 'src/ai-egress/provider-clients.ts';
const FIRST = "if (first.stopReason === 'max_tokens' && opts.cutOffError) {\n        const { tokensOut, latencyMs } = first;";
const SECOND = "if (repair.stopReason === 'max_tokens' && opts.cutOffError) {\n        const { tokensOut, latencyMs } = repair;";
const BREAKS: Array<[string, string, string, string]> = [
  ['the wait is begun again', AD, 'if (waitRanOut || !isRetryable', 'if (!isRetryable'],
  ['every caller asked once', AD, 'opts.cutOffError !== undefined && isAnthropicTimeout(err)', 'isAnthropicTimeout(err)'],
  ['a bare error after the wait', AD, "      throw opts.cutOffError({ why: 'wait ran out', tokensOut: null, latencyMs });\n", ''],
  ['every fault taken for the wait', EG, "typeof timeout === 'function' && err instanceof timeout", 'err !== undefined'],
  ['the wait never seen', EG, "typeof timeout === 'function' && err instanceof timeout", 'false'],
  ['tokens invented for the wait', AD, "why: 'wait ran out', tokensOut: null", "why: 'wait ran out', tokensOut: 0"],
  ['wait called cut off', AD, "why: 'wait ran out', tokensOut", "why: 'cut off', tokensOut"],
  ['call log row says success', AD, '      success: false,', '      success: true,'],
  ['first cut not said', AD, FIRST, FIRST.replace("'max_tokens'", "'none'")],
  ['second cut not said', AD, SECOND, SECOND.replace("'max_tokens'", "'none'")],
  ['second cut told with the first answer', AD, SECOND, SECOND.replace('} = repair', '} = first')],
  ['no log line', SV, '          this.logger.warn(\n            `Program not whole', '          void (\n            `Program not whole'],
  ['weeks for days', SV, 'training_days=${trainingDays}', 'training_days=${input.weeks}'],
  ['no tokens', SV, "tokens=${tokensOut ?? 'unknown'} ", ''],
  ['no milliseconds', SV, ' ms=${latencyMs}', ''],
  ['the client in the line', SV, 'Program not whole: ${why},', 'Program not whole: ${why}, ${input.clientId}'],
  ['another answer than the sentence', SV, '          return programTooLong();\n        },', "          return new Error('no');\n        },"],
  ['size not refused', SV, 'if (trainingDays > PROGRAM_TRAINING_DAYS_MAX) throw programTooLong();', ''],
  ['approve without limits', SV, '}, PROGRAM_CALENDAR_LIMITS);', '});'],
  ['approve 5 seconds', SV, 'timeout: 30_000 }', 'timeout: 5_000 }'],
  ['approve waits 2 seconds', SV, 'maxWait: 10_000', 'maxWait: 2_000'],
];
it.each(BREAKS)('%s', (label, file, from, to) => {
  const whole = readFileSync(file, 'utf8');
  if (whole.split(from).length !== 2) throw new Error('found ' + (whole.split(from).length - 1) + ' times: ' + from);
  writeFileSync(file, whole.replace(from, () => to));
  try {
    const out = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/ai/ai-long-answer.spec.ts', 'test/ai/coach-ai-week-notes.spec.ts'], { encoding: 'utf8' });
    const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● .+›/.test(l)).map((l) => l.trim()))];
    const count = /^Tests:.*$/m.exec(text)?.[0] ?? 'no count';
    process.stdout.write('##[error]BREAK ' + label + ': ' + count + ' | ' + red.map((l) => l.split('›').pop()?.trim().slice(0, 60)).join(' ; ').slice(0, 330) + '\n');
    expect(out.status).not.toBe(0);
    expect(red.length).toBeGreaterThan(0);
  } finally {
    writeFileSync(file, whole);
  }
}, 180_000);
