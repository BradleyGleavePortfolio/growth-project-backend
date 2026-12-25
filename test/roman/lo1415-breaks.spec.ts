// @ts-nocheck
// LO lens: this change's own tests on main's code, then on breaks of my own. Throwaway.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const D = 'src/roman/context';
const S = `${D}/roman-client-context.service.ts`;
const R = `${D}/roman-client-context.renderer.ts`;
const T = `${D}/roman-client-context.types.ts`;
const SPECS = ['test/roman/roman-day-exercises.spec.ts', 'test/roman/roman-client-context.spec.ts'];
jest.setTimeout(420_000);
const say = (s) => process.stdout.write(`BREAK| ${s}\n`);
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', '--silent', ...SPECS], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const total = /^Tests:.*$/m.exec(out)?.[0] ?? 'no total';
  const red = [...new Set([...out.matchAll(/^\s+● (.*)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, total, red, ts: /error TS|TS\d{4}/.exec(out)?.[0] };
};
const BREAKS = [
  ['the line also when nothing is missing', R, 'day.exercises.length >= day.exercise_count', 'day.exercises.length > day.exercise_count'],
  ['the count of a live plan is what was read', S, 'exerciseCount: _count.exercises', 'exerciseCount: _count && exercises.length'],
  ['the ninth has its cue', S, 'i < ROMAN_CTX_LIMITS.day_whole_exercises', 'i <= ROMAN_CTX_LIMITS.day_whole_exercises'],
  ['the live plan read backwards', S, "orderBy: { order: 'asc' },\n                    take: ROMAN", "orderBy: { order: 'desc' },\n                    take: ROMAN"],
  ['23 in place of 24', S, 'day_exercises: 24', 'day_exercises: 23'],
  ['archived rows counted', S, '_count: { select: { exercises: { where: { archived_at: null } } } }', '_count: { select: { exercises: true } }'],
  ['cues of an earlier coach without a grant', S, 'if (s && !mayUse(s.row.assigned_by_coach_id)) {', 'if (s && false) {'],
  ['the line leaves out Train', R, ' and that Train shows all of it; never guess.', '; never guess.'],
  ['the late step keeps the next day', R, 'if (next) next.exercises = [];', ''],
  ['the first step cuts today', R, 'const next = ctx.plan?.next_session;\n      if (!next ||', 'const next = ctx.plan?.today_session;\n      if (!next ||'],
];
it('breaks', () => {
  const [s0, r0, t0] = [S, R, T].map((f) => readFileSync(f, 'utf8'));
  const back = () => { writeFileSync(S, s0); writeFileSync(R, r0); writeFileSync(T, t0); };
  const base = run();
  say(`head as it is: ${base.ok ? 'green' : 'RED'} ${base.total}`);
  const stayed = [];
  try {
    const main = (f) => readFileSync(f, 'utf8').replace("'./lo-main.renderer'", "'./roman-client-context.renderer'").replace(/'\.\/lo-main\.types'/g, "'./roman-client-context.types'");
    writeFileSync(S, main(`${D}/lo-main.service.ts`)); writeFileSync(R, main(`${D}/lo-main.renderer.ts`)); writeFileSync(T, main(`${D}/lo-main.types.ts`));
    const m = run(); back();
    say(`on main's code: ${m.ok ? 'GREEN' : 'red'} ${m.total}`); m.red.forEach((x) => say(`   ${x}`));
    for (const [name, f, a, b] of BREAKS) {
      const t = readFileSync(f, 'utf8');
      if (t.split(a).length !== 2) { say(`${name}: NOT APPLIED (${t.split(a).length - 1})`); stayed.push(name); continue; }
      writeFileSync(f, t.replace(a, () => b));
      const r = run(); back();
      say(`${name}: ${r.ok ? 'STAYED GREEN' : 'red'} ${r.total}${r.ts ? ` ${r.ts}` : ''}`); r.red.slice(0, 3).forEach((x) => say(`   ${x}`));
      if (r.ok) stayed.push(name);
    }
  } finally { back(); }
  say(`stayed green or not applied: ${stayed.join('; ') || 'none'}`);
});
