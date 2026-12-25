import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/check-ins/check-ins.service.ts", "          await tx.$queryRaw`SELECT \"id\" FROM \"User\" WHERE \"id\" = ${coachId} FOR KEY SHARE`;\n", ""]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '23-mine-coach-row-not-taken';
process.env.LS_ONLY = 'taking a deletion back';
afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./ls-checkin-safe-rls.spec');
