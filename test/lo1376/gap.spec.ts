// @ts-nocheck
/* LO lens: do the two breaks that stayed green change an answer? Run against my random calendars. Throwaway: never merged. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
const F = 'src/scheduling/time-offer.ts';
const out = [];
afterAll(() => process.stdout.write(`\nLOGAP-BEGIN\n${out.join('\n')}\nLOGAP-END\n`));
it.each([
  ['M06 the starts of several offers not in order', 'ahead: ahead.sort()', 'ahead'],
  ['M07 only the last offer sets the span', '      ahead.push(...(kinds.get(kindOf(offer))?.ahead ?? []));\n', ''],
])('%s', (name, from, to) => {
  const src = fs.readFileSync(F, 'utf8');
  expect(src.split(from)).toHaveLength(2);
  fs.writeFileSync(F, src.replace(from, () => to));
  let r;
  try { r = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/lo1376/fuzz.spec.ts'], { encoding: 'utf8', maxBuffer: 1 << 28 }); } finally { fs.writeFileSync(F, src); }
  out.push(`${name}: status=${r.status} ${(r.stdout.match(/wrong=\d+/) ?? [''])[0]} ${(r.stdout.match(/^seed .*$/m) ?? [''])[0]}`);
  expect(r.status === 0 || r.status === 1).toBe(true);
}, 600000);
