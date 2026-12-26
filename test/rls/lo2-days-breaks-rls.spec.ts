// @ts-nocheck
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const F = 'src/packages/drip-fire-at.ts';
const G = 'src/packages/text-gate.ts';
const P = 'src/packages/purchase-fanout.service.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const C = 'src/packages/package-contents.service.ts';
const U = 'src/packages/package-push.service.ts';
export const cut = (s: string, from: string, to: string) => {
  const a = s.indexOf(from);
  const b = s.indexOf(to, a) + to.length;
  if (a < 0 || b < to.length) throw new Error(`no ${from}`);
  return [s.slice(0, a) + s.slice(b), s.slice(a, b)];
};
const swap = (a: string, b: string) => (s: string) => {
  if (!s.includes(a)) throw new Error(`no ${a}`);
  return s.replace(a, () => b);
};
const breaks: Array<[string, string, (s: string) => string]> = [
  ['M00 nothing', F, (s) => s],
  ['M01 point 1: the day read by the hour of the client', F, swap('const day = localDate(picked, pressed ?? zone);', 'const day = pressed ? localDate(picked, zone) : localDate(picked, zone);')],
  ['M02 point 1: the zone of who presses is not read', U, swap('? await coachZone(this.prisma, opts.pressedBy ?? coachUserId)', '? await Promise.resolve(null as string | null)')],
  ['M03 point 2: the phone of the coach is not asked', F, swap("typeof coach === 'string' ? await coachZone(db, coach) : await coach()", "typeof coach === 'string' ? null : null as string | null")],
  ['M04 point 2: only at a purchase', F, swap("typeof coach === 'string' ? await coachZone(db, coach) : await coach()", "typeof coach === 'string' ? (null as string | null) : await coach()")],
  ['M05 point 3: planned at the hour of the guess', F, swap('return own || hour < east ? hour : east;', 'void east; void own; return hour;')],
  ['M06 point 3: the gate does not hold an early row', G, swap('  if (!hour || hour <= now) return false;', '  if (!hour || hour <= now || plan.early) return false;')],
  ['M07 point 3: a zone of the coach counts as the own one', F, swap("own: found.source !== 'assigned_coach'", 'own: true')],
  ['M08 point 3: the later of the two moments', F, swap('return own || hour < east ? hour : east;', 'return own || hour > east ? hour : east;')],
  ['M09 point 4: any zone moves any row', G, swap('  if (!own && !plan.early) return false;\n', '  void own;\n')],
  ['M10 point 4: a guess never moves a row', G, swap('  if (!own && !plan.early) return false;\n', '  if (!own) return false;\n')],
  ['M11 point 5: without the hour it read', G, swap("status: 'pending', fire_at: row.fire_at }", "status: 'pending' }")],
  ['M12 point 5: without the status', G, swap("status: 'pending', fire_at: row.fire_at }", 'fire_at: row.fire_at }')],
];
it('each break turns a named case red', () => {
  const out: string[] = [];
  for (const [name, file, change] of breaks) {
    const whole = readFileSync(file, 'utf8');
    try {
      let red = '';
      try {
        writeFileSync(file, change(whole));
        const run = spawnSync('npx', ['jest', 'test/package-days.spec.ts', '--json', '--silent'], { encoding: 'utf8', maxBuffer: 1e9 });
        const answer = JSON.parse(run.stdout.slice(run.stdout.indexOf('{"numFailed')));
        const cases = answer.testResults.flatMap((t: { assertionResults: Array<{ status: string; title: string }> }) => t.assertionResults);
        const failed = cases.filter((c: { status: string }) => c.status === 'failed').map((c: { title: string }) => c.title);
        red = `${failed.length} of ${cases.length}: ${failed.slice(0, 3).join(' ## ')}${cases.length ? '' : answer.testResults[0].message.slice(0, 300)}`;
      } catch (e) {
        red = `ERROR ${(e as Error).message}`.slice(0, 300);
      }
      out.push(`LO2 BREAK ${name} | red ${red}`);
    } finally {
      writeFileSync(file, whole);
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
}, 3_000_000);
