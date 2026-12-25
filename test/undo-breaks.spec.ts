/** Throwaway: each changed line undone once, the tests of the change run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const [EDITS, SERVICE, DTO, ROUTE] = ['plan-day-edits', 'plan-days.service', 'plan-days.dto', 'plan-days.controller'].map((f) => `src/workout-builder/${f}.ts`);
const ARGS: string[] = ['test/plan-day-undo.spec.ts', 'test/plan-day-edits.spec.ts', 'test/plan-days-tell-be.spec.ts'];
const UNDONE: [string, string, string, string][] = [
  ["m1 the old writer of the note", EDITS, "  if (change.note_by !== undefined) return change.note_by;\n", ""],
  ["m2 last keeps the writer of the note before", EDITS, "note_by_before: edits?.note_by ?? null,", "note_by_before: null,"],
  ["m3 the column gives it back", EDITS, "      note_by_before: TEXT.optional(),\n", ""],
  ["m4 a column without it is read", EDITS, "TEXT.optional()", "TEXT"],
  ["m5 the numbers of the kept version", EDITS, "new Set(named.map(", "new Set(day.rows.map("],
  ["m6 the call names the kept version", EDITS, "{ ...by, note, note_by }, before.rows)", "{ ...by, note, note_by })"],
  ["m7 its latest change only", EDITS, " || edits.last.change_id !== changeId", ""],
  ["m8 what stands is what it left", EDITS, "  if (last.version !== versionText(rows, stands)) return null;\n", ""],
  ["m9 the note alone", EDITS, "if (!last.exercises) {", "if (last.exercises === null) {"],
  ["m10 no version kept", EDITS, "  if (!before) return null;\n", "  if (!before) return { rows, note: stands, edits };\n"],
  ["m11 the version of this change", EDITS, "versions.find((v) => v.change_id === changeId)", "versions[versions.length - 1]"],
  ["m12 the note comes back with the exercises", EDITS, "return back && { ...back, note };", "return back && { ...back, note: stands };"],
  ["m13 the note of before a note alone", EDITS, "return { rows, note, edits: withNewNote(", "return { rows, note: stands, edits: withNewNote("],
  ["m14 its writer with a note alone", EDITS, "withNewNote(day, { ...by, note, note_by })", "withNewNote(day, { ...by, note })"],
  ["m15 its writer with the exercises", EDITS, "{ ...by, note, note_by }, before.rows", "{ ...by, note }, before.rows"],
  ["m16 a day that reads the same tells nobody", SERVICE, "        if (before !== dayText(next.rows, next.note)) was.set(id, before);", "        was.set(id, before);"],
  ["m17 nothing taken back, nothing read for a notice", SERVICE, "was.size > 0) {\n      void tellWorkoutChange(this.prisma, this.notifications, { clientId, zone, was });\n    }\n    const went", "was.size >= 0) {\n      void tellWorkoutChange(this.prisma, this.notifications, { clientId, zone, was });\n    }\n    const went"],
  ["m18 the notice", SERVICE, "      void tellWorkoutChange(this.prisma, this.notifications, { clientId, zone, was });\n    }\n    const went", "    }\n    const went"],
  ["m19 the same key again", SERVICE, "      if (known.length > 0) return known.map((d) => d.id);\n", ""]
];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...ARGS], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-600), types: /error TS\d+.*/.exec(all)?.[0] };
};
it('every one of them is found by a named case', () => {
  const [lines, alive]: string[][] = [[], []];
  const clean = run();
  process.stdout.write(`\nKILL| as it is: ${clean.ok} ${clean.tests}\n`);
  for (const [name, file, from, to] of UNDONE) {
    const real = readFileSync(file, 'utf8');
    if (real.split(from).length !== 2) { process.stdout.write(`\nKILL| ${name}: NOT ONE PLACE (${real.split(from).length - 1})\n`); alive.push(name); continue; }
    let got: ReturnType<typeof run>;
    try {
      writeFileSync(file, real.replace(from, () => to));
      got = run();
    } finally {
      writeFileSync(file, real);
    }
    if (got.ok || got.types || got.red.length === 0) alive.push(name);
    process.stdout.write(`\nKILL| ${name}: ${got.ok ? 'ALIVE' : 'red'} ${got.tests} ${got.types ?? ''} ${got.red.join(' || ')}\n`);
  }
  expect(clean.ok).toBe(true);
  expect(alive).toEqual([]);
}, 1_500_000);
