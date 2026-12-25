import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/check-ins/check-in-questions.ts", "  keptAsks(answers)\n    .flatMap(({ own })", "  keptAsks(answers)\n    .slice(0, 1)\n    .flatMap(({ own })"]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '04-first-check-in-alone';

afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./check-in-kept-rls.spec');
