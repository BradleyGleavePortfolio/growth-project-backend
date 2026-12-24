import { execFileSync, spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const LIVE = 'test/rls/builder-note-be.spec.ts';
const PLAIN = 'test/builder-note-be.spec.ts';
const W = 'src/workout-builder/';
const AI = 'src/ai/gateway/materialisers/';
type Edit = [file: string, from: string, to: string, times?: number];
type Break = { name: string; edits: Edit[]; red: string[]; suites?: string[] };
const BREAKS: Break[] = [
  { name: 'nothing undone', edits: [], red: [] },
  { name: 'writer: the shared function without the key', edits: [[`${W}plan-exercise-fields.ts`, '    day_note: plan.day_note ?? null,\n', '']], red: ['undo twice', 'every version that the services wrote', 'has the note of each master day'] },
  { name: 'writer: the library without the key', edits: [[`${W}program-library.service.ts`, '          day_note: source.dayNote,\n        }),', '        }),']], red: ['a week copied day by day', 'every version that the services wrote', 'that writes a version of a workout'] },
  { name: 'writer: a new workout from Ask AI without the key', edits: [[`${AI}create-workout-plan.materialiser.ts`, '                day_note: baseline.day_note ?? null,\n              } as', '              } as']], red: ['an approved AI assign', 'every version that the services wrote', 'that writes a version of a workout'] },
  { name: 'writer: a change by Ask AI without the key', edits: [[`${AI}edit-workout-plan.materialiser.ts`, '                day_note: locked.day_note ?? null,\n', '']], red: ['a change by Ask AI', 'every version that the services wrote', 'that writes a version of a workout'] },
  { name: 'writer: the import without the key', edits: [['src/scout/reconstruct/native/native-writers.ts', '          day_note: null,\n', '']], red: ['that writes a version of a workout'], suites: [PLAIN] },
  { name: 'writer: an undo without the key', edits: [[`${W}workout-builder-autosave.service.ts`, '              day_note: restored.day_note,\n', '']], red: ['a version from before the note'] },
  { name: 'copy: fork and clone without the note', edits: [[`${W}workout-builder.service.ts`, '          day_note: src.day_note,\n', '']], red: ['every copy has them'] },
  { name: 'copy: a program to many clients without the note', edits: [[`${W}program-delivery.service.ts`, '        day_note: src.day_note,\n', '']], red: ['every copy has them'] },
  { name: 'copy: a day put into a program without the note', edits: [[`${W}program-library.service.ts`, '        day_note: source.dayNote,\n        program_id', '        program_id']], red: ['every copy has them', 'a week copied day by day'] },
  { name: 'copy: a day taken from another without the note', edits: [[`${W}program-library.service.ts`, 'dayNote: src.day_note,', 'dayNote: null,']], red: ['a week copied day by day'] },
  { name: 'copy: a program copied as a program without the note', edits: [[`${W}program-library.service.ts`, 'dayNote: p.day_note,', 'dayNote: null,']], red: ['every copy has them'] },
  { name: 'copy: sign-up reads the master without the note', edits: [['src/onboarding/onboarding.service.ts', '        day_note: p.day_note,\n', '']], red: ['has the note of each master day'], suites: [PLAIN] },
  { name: 'copy: sign-up writes the row without the note', edits: [['src/onboarding/program-writer.ts', '        day_note: plan.data.day_note,\n', '']], red: ['the whole program for one client', 'has the note of each master day'] },
  { name: 'copy: a new workout from an old one without the note', edits: [[`${AI}create-workout-plan.materialiser.ts`, 'return { ...snap, day_note: seed.day_note };', 'return snap;']], red: ['an approved AI assign'] },
  { name: "day: one workout without the note", edits: [[`${W}workout-builder.service.ts`, '              ...(plan.day_note ? { client_note: plan.day_note } : {}),\n', '']], red: ['is read back; Thursday', "that makes a client's day"] },
  { name: 'day: a program in place without the note', edits: [[`${W}workout-builder.service.ts`, 'plan.client_note || source.day_note', 'plan.client_note']], red: ['the whole program for one client', 'an AI program'] },
  { name: 'day: a program to many clients without the note', edits: [[`${W}program-delivery.service.ts`, '        client_note: src.day_note,\n', '']], red: ['45 clients', "that makes a client's day"] },
  { name: 'day: the approved assign without the note', edits: [[`${AI}assign-workout.materialiser.ts`, '            ...(plan.day_note ? { client_note: plan.day_note } : {}),\n', '']], red: ['an approved AI assign', "that makes a client's day"] },
  { name: 'the AI week note no longer first', edits: [[`${W}workout-builder.service.ts`, 'plan.client_note || source.day_note', 'source.day_note || plan.client_note']], red: ['an AI program'] },
  { name: 'only spaces stored as they are', edits: [[`${W}workout-builder-autosave.dto.ts`, '          .trim()\n', '']], red: ['takes only spaces', 'is read back; Thursday'] },
  { name: 'an empty note stored as an empty text', edits: [[`${W}workout-builder-autosave.dto.ts`, '          .transform((note) => note || null)\n', '']], red: ['takes nothing, as no note', 'is read back; Thursday'] },
  { name: '281 letters taken', edits: [[`${W}workout-builder-autosave.dto.ts`, 'if (input.length <= DAY_NOTE_MAX_LEN) return;', 'if (input.length <= DAY_NOTE_MAX_LEN + 1) return;']], red: ['refuses 281 letters'], suites: [PLAIN] },
  { name: 'an emoji counted as one letter', edits: [[`${W}workout-builder-autosave.dto.ts`, 'if (input.length <= DAY_NOTE_MAX_LEN) return;', 'if (Array.from(input).length <= DAY_NOTE_MAX_LEN) return;']], red: ['refuses 140 emoji and a letter'], suites: [PLAIN] },
  { name: 'an unknown key let through', edits: [[`${W}workout-builder-autosave.dto.ts`, "      .strict()\n      .refine((v) => Object.keys(v).length > 0, {\n        message: 'plan_meta.meta", "      .refine((v) => Object.keys(v).length > 0, {\n        message: 'plan_meta.meta"]], red: ['refuses an unknown key'], suites: [PLAIN] },
  { name: 'an old version leaves the note standing', edits: [[`${W}workout-builder-autosave.service.ts`, '              ...restored,\n', "              ...(target.plan_meta_json && 'day_note' in Object(target.plan_meta_json) ? restored : { ...restored, day_note: undefined }),\n"]], red: ['a version from before the note'] },
  { name: 'an undo leaves the note', edits: [[`${W}workout-builder-autosave.service.ts`, "    if (typeof meta.day_note === 'string') out.day_note = meta.day_note;\n", '']], red: ['undo twice', 'a change by Ask AI'] },
  { name: 'an undo leaves the minutes', edits: [[`${W}workout-builder-autosave.service.ts`, "    if (typeof minutes === 'number' || minutes === null) out.duration_estimate_minutes = minutes;\n", '']], red: ['undo twice', 'a version from before the note'] },
  { name: 'an undo clears minutes the version does not name', edits: [[`${W}workout-builder-autosave.service.ts`, "if (typeof minutes === 'number' || minutes === null) out.duration_estimate_minutes = minutes;\n", "out.duration_estimate_minutes = typeof minutes === 'number' ? minutes : null;\n"]], red: ['a version from before the note'] },
  { name: 'the minutes are taken and not saved', edits: [[`${W}workout-builder-autosave.service.ts`, "    if (typeof minutes === 'number' || minutes === null) data.duration_estimate_minutes = minutes;\n", '']], red: ['undo twice'] },
  { name: "the client's list sends the workout's note", edits: [[`${W}workout-builder.service.ts`, '          omit: { day_note: true },\n', '', 2]], red: ["the client reads the day's note"] },
  { name: 'one more question to the database when there is a note', edits: [[`${W}workout-builder.service.ts`, '      const client_note = plan.client_note || source.day_note;\n', '      if (source.day_note) await this.readPlanOfADay(tx, plan.id);\n      const client_note = plan.client_note || source.day_note;\n']], red: ['giving a workout or a program asks'] },
];

const url = new URL(process.env.TEST_DATABASE_URL ?? '');
const admin = new URL(url);
admin.pathname = '/postgres';
admin.search = '';
const psql = (sql: string) => execFileSync('psql', [admin.toString(), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
const run = (suite: string): string[] => {
  const out = `/tmp/break-${Date.now()}.json`;
  const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' };
  if (suite === LIVE) {
    psql('DROP DATABASE IF EXISTS rls_break WITH (FORCE)');
    psql('CREATE DATABASE rls_break TEMPLATE rls_replay');
    const own = new URL(url);
    own.pathname = '/rls_break';
    env.TEST_DATABASE_URL = own.toString();
  } else delete env.TEST_DATABASE_URL;
  const config = suite === LIVE ? 'jest.rls.config.js' : 'jest.config.js';
  const args = ['jest', '--config', config, suite, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`];
  spawnSync('npx', args, { env, stdio: 'ignore' });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  if (r.numTotalTests === 0) return [`NOT RUN: ${String(r.testResults[0]?.message).slice(0, 600)}`];
  return r.testResults.flatMap((f: { assertionResults: { status: string; title: string }[] }) =>
    f.assertionResults.filter((a) => a.status !== 'passed').map((a) => a.title),
  );
};

describe('each part undone turns a named case red', () => {
  it.each(BREAKS)('BREAK $name', ({ name, edits, red, suites = [LIVE, PLAIN] }) => {
    const kept = new Map<string, string>();
    let found: string[] = [];
    try {
      for (const [file, from, to, times = 1] of edits) {
        const text = readFileSync(file, 'utf8');
        if (!kept.has(file)) kept.set(file, text);
        if (text.split(from).length - 1 !== times) throw new Error(`${name}: ${text.split(from).length - 1} places in ${file}`);
        writeFileSync(file, text.split(from).join(to));
      }
      found = suites.flatMap(run);
    } finally {
      for (const [file, text] of kept) writeFileSync(file, text);
    }
    process.stdout.write(`BREAK-RESULT ${JSON.stringify({ name, red: found })}\n`);
    for (const part of red) expect(found.filter((t) => t.includes(part))).not.toEqual([]);
    expect(found.filter((t) => t.startsWith('NOT RUN'))).toEqual([]);
    if (red.length === 0) expect(found).toEqual([]);
  }, 300_000);
});
