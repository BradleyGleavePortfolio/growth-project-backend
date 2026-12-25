import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/ai/gateway/private-context.service.ts", "    if ((safety && needsCoach(safety)) || answersNeedCoach(row.answers)) {\n", "    if ((safety && needsCoach(safety)) || answersNeedCoach(row.answers)) {\n      this.logger.warn(JSON.stringify(row.answers));\n"]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '25-mine-answers-in-a-log';
process.env.LS_ONLY = 'a letter of it anywhere';

afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./ls-checkin-safe-rls.spec');
