import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/ai/gateway/private-context.service.ts", " || answersNeedCoach(row.answers)", ""]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '21-mine-answers-not-read';
process.env.LS_ONLY = 'hide the words';
afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./ls-checkin-safe-rls.spec');
