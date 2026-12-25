import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/check-ins/check-ins.service.ts", "          await tx.$queryRaw`SELECT \"id\" FROM \"User\" WHERE \"id\" = ${coachId} FOR KEY SHARE`;\n          return save(tx, await this.keepAnswers(tx, clientId, day, ask));\n", "          const kept = await this.keepAnswers(tx, clientId, day, ask);\n          await tx.$queryRaw`SELECT \"id\" FROM \"User\" WHERE \"id\" = ${coachId} FOR KEY SHARE`;\n          return save(tx, kept);\n"]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '11-coach-row-after';

afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./check-in-kept-rls.spec');
