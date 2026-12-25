import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const SV = 'src/ai/coach/coach-ai.service.ts';
const PR = 'src/ai/prompts/workout-program.prompt.ts';
const OWN = '    await this.assertCoachOwnsClient(coachId, input.clientId);\n';
const NOTE = '    // Credits and consent guard spending and sending; a size refused here does neither.\n';
const CHECK = '    if (input.weeks * input.daysPerWeek > PROGRAM_TRAINING_DAYS_MAX) throw programTooLong();\n';
const POOL = '    const budgetCoachId = await this.assertBudget(coachId, COACH_AI_CAPABILITIES.WORKOUT_PROGRAM);\n';
const BREAKS: Array<[string, string, string, string]> = [
  ['no refusal before the call', SV, CHECK, ''],
  ['56 refused too', SV, 'input.daysPerWeek > PROGRAM_TRAINING_DAYS_MAX', 'input.daysPerWeek >= PROGRAM_TRAINING_DAYS_MAX'],
  ['weeks only', SV, 'input.weeks * input.daysPerWeek >', 'input.weeks >'],
  ['sum in place of product', SV, 'input.weeks * input.daysPerWeek >', 'input.weeks + input.daysPerWeek >'],
  ['another error', SV, CHECK, CHECK.replace('programTooLong()', "new Error('too long')")],
  ['55', PR, 'PROGRAM_TRAINING_DAYS_MAX = 56', 'PROGRAM_TRAINING_DAYS_MAX = 55'],
  ['57', PR, 'PROGRAM_TRAINING_DAYS_MAX = 56', 'PROGRAM_TRAINING_DAYS_MAX = 57'],
  ['before the check of the client', SV, OWN + NOTE + CHECK, CHECK + OWN],
  ['after the credits', SV, CHECK + POOL, POOL + CHECK],
  ['cut-off answer not said', SV, '        cutOffError: programTooLong,\n', ''],
  ['code', SV, "'ai_program_too_long'", "'too_long'"],
  ['words', SV, 'Choose fewer weeks or fewer days a week, then generate again.', 'Try again.'],
  ['status', SV, '  new UnprocessableEntityException({', '  new BadRequestException({'],
];
it.each(BREAKS)('%s', (label, file, from, to) => {
  const whole = readFileSync(file, 'utf8');
  if (whole.split(from).length !== 2) throw new Error('found ' + (whole.split(from).length - 1) + ' times: ' + from);
  writeFileSync(file, whole.replace(from, () => to));
  try {
    const out = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/ai/ai-long-answer.spec.ts'], { encoding: 'utf8' });
    const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● .+›/.test(l)).map((l) => l.trim()))];
    const count = /^Tests:.*$/m.exec(text)?.[0] ?? 'no count';
    process.stdout.write('##[error]BREAK ' + label + ': ' + count + ' | ' + red.map((l) => l.split('›').pop()?.trim().slice(0, 50)).join(' ; ').slice(0, 330) + '\n');
    expect(out.status).not.toBe(0);
    expect(red.length).toBeGreaterThan(0);
  } finally {
    writeFileSync(file, whole);
  }
}, 120_000);
