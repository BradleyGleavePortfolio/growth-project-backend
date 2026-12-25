import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const restore = () => execFileSync('git', ['checkout', '--', 'src']);
restore();
for (const [file, from, to] of [["src/ai/gateway/private-context.service.ts", "found.short_circuit || found.class === 'eating_disorder_risk'", "found.short_circuit"]] as string[][]) {
  const text = readFileSync(file, 'utf8');
  if (text.split(from).length !== 2) throw new Error('the break does not fit');
  writeFileSync(file, text.replace(from, () => to));
}
process.env.LS_BREAK = '02-crisis-alone';

afterAll(restore);
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./check-in-kept-rls.spec');
