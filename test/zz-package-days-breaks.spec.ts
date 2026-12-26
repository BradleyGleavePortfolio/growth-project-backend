import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const F = 'src/packages/drip-fire-at.ts';
const G = 'src/packages/text-gate.ts';
const P = 'src/packages/purchase-fanout.service.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const C = 'src/packages/package-contents.service.ts';
const U = 'src/packages/package-push.service.ts';
const cut = (s: string, from: string, to: string) => {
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
  ['R01 the picked day on the clock of the client', F, swap('const day = localDate(picked, pressed ?? zone);', 'const day = localDate(picked, zone);')],
  ['R02 the head coach, not who presses', U, swap('opts.pressedBy ?? coachUserId', 'coachUserId')],
  ['R03 the zone of the phone of the coach left out', F, swap("zone: guess ?? 'America/Los_Angeles'", "zone: guess && 'America/Los_Angeles' || 'America/Los_Angeles'")],
  ['R04 no early look', F, swap('return own || hour < east ? hour : east;', 'return own || hour > east ? hour : hour;')],
  ['R05 no early mark at a purchase', F, swap(', ...(!own && { early: true as const })', '')],
  ['R06 no early mark by hand', F, swap('    ...(!clock.own && { early: true }),\n', '')],
  ['R07 a guess moves a row planned on the own zone', G, swap('  if (!own && !plan.early) return false;\n', '')],
  ['R08 the condition on fire_at', G, swap("status: 'pending', fire_at: row.fire_at }", "status: 'pending' }")],
  ['R09 the condition on the status', G, swap("status: 'pending', fire_at: row.fire_at }", 'fire_at: row.fire_at }')],
  ['R10 push to existing judges by the early look', C, swap('if (!hour || hour <= now) return {};', 'if (!hour || next.fire_at <= now) return {};')],
  ['R11 Right away today with the date of the coach', F, swap('plan: plan(localDate(now, zone)) }', 'plan: plan(day) }')],
  ['R12 today read on the clock of the client', F, swap('day <= localDate(now, pressed ?? zone)', 'day <= localDate(now, zone)')],
  ['R13 the early look for a known client too', F, swap('return own || hour < east ? hour : east;', 'return hour < east ? hour : own ? east : east;')],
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
      out.push(`BREAK ${name} | red ${red}`);
    } finally {
      writeFileSync(file, whole);
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
}, 3_000_000);
