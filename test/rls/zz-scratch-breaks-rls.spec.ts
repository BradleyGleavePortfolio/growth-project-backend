import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const S = 'src/workout-builder/plan-days.service.ts';
const E = 'src/workout-builder/plan-day-edits.ts';
const B = 'src/workout-builder/workout-builder.service.ts';
const R = 'src/workout-builder/planned-workout-removal.ts';
const G = 'src/workout-builder/program-guards.ts';
const D = 'src/workout-builder/plan-days.dto.ts';
const P = 'src/workout/planned-day.ts';
const C = 'src/workout-builder/plan-days.controller.ts';
/** name, file, what goes, what comes, the text to search after */
const BREAKS: [string, string, string, string, string][] = [
  ['00 nothing', S, 'async move(', 'async move(', ''],
  ['01 move: no look before', S, 'await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);', '', 'async move('],
  ['02 move: no look below the lock', S, 'await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);', '', 'private async lock('],
  ['03 move: no lock', S, 'await this.lock(tx, caller, clientId, ids);', 'await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);', 'async move('],
  ['04 move: days of any client', S, 'where: { id: { in: ids }, client_id: clientId }', 'where: { id: { in: ids } }', 'async move('],
  ['05 move: the key is not known', S, 'last?.change_id === key', 'last?.change_id === undefined && key === ""', 'async move('],
  ['06 move: the answer of the key names every day', S, 'last.ids.includes(one)', 'one', 'async move('],
  ['07 move: any date', S, 'assertWithinAYear(to, today);', '', 'async move('],
  ['08 move: a finished day goes', S, "if (a.completed_at) throw refused('day_done');", '', 'async move('],
  ['09 move: wherever it stands', S, "if (a.day !== from) throw refused('day_changed');", '', 'async move('],
  ['10 move: finished ones of also go', S, '!d || d.completed_at || (d', '!d || (d', 'async move('],
  ['11 move: left out ones of also go', S, 'one !== id', 'false', 'async move('],
  ['12 move: the day itself, left out, stays out', S, 'one !== id', 'true', 'async move('],
  ['13 move: the same date is written', S, 'by === 0', 'false', 'async move('],
  ['14 move: also before today', S, 'return day < today ? [] : ', 'return ', 'async move('],
  ['15 move: nothing goes, still written', S, 'if (goes.length === 0) return [];', '', 'async move('],
  ['16 move: no copy for an old day', S, 'if (!copy) await this.workoutBuilder.writeAssignmentSnapshot(tx, id, a.workout_plan_id);', '', 'async move('],
  ['17 move: a left out day stays left out', S, ', "skipped_at" = NULL', '', 'async move('],
  ['18 move: the edits are lost', S, `COALESCE("coach_edits_json", '{}') || `, '', 'async move('],
  ['19 move: no audit row', S, 'await this.record(tx, caller, clientId, id, source, what);', '', 'async move('],
  ['20 move: the edited day twice', S, '...also.filter((other) => other !== id)', '...also', 'async move('],
  ['21 noon everywhere', P, 'localDay(noon) === day ? noon : new Date(day)', 'localDay(noon) ? noon : noon', 'plannedMoment('],
  ['22 the plain date everywhere', P, 'localDay(noon) === day ? noon : new Date(day)', 'localDay(noon) ? new Date(day) : noon', 'plannedMoment('],
  ['23 a save loses the move', S, `jsonb_strip_nulls(jsonb_build_object('moved', s."coach_edits_json"->'moved')) || w."edits"`, 'w."edits"', 'private writeDays('],
  ['24 a move alone reads as a damaged column', S, 'edits !== null || !hasEdits(column)', 'edits !== null || column === null', 'function storedDay('],
  ['25 hasEdits: any column', E, " && Object.keys(column).join() !== 'moved'", '', 'export const hasEdits'],
  ['26 the edits forget the move', E, '  moved: MOVED.optional(),\n', '', 'const EDITS'],
  ['27 removal: a move is a change', R, 'hasEdits(snapshot.coach_edits_json)', 'snapshot.coach_edits_json !== null', 'function keptExercises('],
  ['30 add: no look before', S, 'await this.workoutBuilder.assertMayGiveTo(caller.id, clientId);', '', 'async add('],
  ['31 add: no look inside', S, 'await this.workoutBuilder.assertMayGiveTo(caller.id, clientId, tx);', '', 'async add('],
  ['33 add: the client is not held', S, 'await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${clientId} FOR SHARE`;', '', 'async add('],
  ['34 add: one key for every client', S, '${caller.id}:${clientId}:${key}', '${caller.id}:${key}', 'async add('],
  ['35 add: one key for every coach', S, '${caller.id}:${clientId}:${key}', '${clientId}:${key}', 'async add('],
  ['36 add: the key is not asked before', S, 'if (before) return answer(before);', '', 'async add('],
  ['37 add: any date', S, 'assertWithinAYear(sent.day, today);', '', 'async add('],
  ['38 add: any version', S, 'revision !== undefined && revision !== workout.head_revision_id', 'false', 'async add('],
  ['39 add: a number that is not there', S, "if (!first) throw new BadRequestException('exercises: a number is not in this workout');", '', 'async add('],
  ['40 add: an empty workout', S, "if (first.rows.length === 0) throw new BadRequestException('exercises: there is none');", '', 'async add('],
  ['41 add: without the note', S, 'client_note: note }', 'client_note: saved.note }', 'async add('],
  ['42 add: the key is not kept', S, '            idempotency_key,\n', '', 'async add('],
  ['43 add: without the changes', S, 'if (first.edits) {', 'if (first.edits && !tx) {', 'async add('],
  ['44 add: no audit row', S, 'await this.record(tx, caller, clientId, id, source, what);', '', 'async add('],
  ['45 add: the second of two at once fails', S, 'const first = twice ? await known() : null;', 'const first = twice ? null : null;', 'async add('],
  ['46 add: nobody is told', S, 'this.workoutBuilder.notifyProgramAssigned(clientId, added.id, added.workout_plan_id);', '', 'async add('],
  ['47 add: the workout is not held', B, 'await tx.$executeRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${planId} FOR KEY SHARE`;', '', 'async readSavedToGive('],
  ['48 add: workouts of any coach', G, '...{ coach_id: coachId, program_id: null', '...{ program_id: null', 'savedWorkoutsWhere'],
  ['49 add: program days', G, 'program_id: null, archived_at', 'archived_at', 'savedWorkoutsWhere'],
  ['50 add: archived workouts', G, ', archived_at: null }', ' }', 'savedWorkoutsWhere'],
  ['51 first state: what it was is kept', E, 'edits: { ...next.edits, first: next.rows, ...none }', 'edits: next.edits', 'export function firstState('],
  ['52 first state: the first rows are the ones of the workout', E, 'first: next.rows, ', '', 'export function firstState('],
  ['53 first state: as it is counts as changed', E, 'if (!changed && change.note === note) return { rows, edits: null };', '', 'export function firstState('],
  ['54 a list that changes nothing counts', E, 'list !== undefined && !leavesAll(rows, list)', 'list !== undefined', 'export function firstState('],
  ['55 a note as it stands is written trimmed', S, 'sent === undefined || sent === (stands?.trim() || null) ? stands : sent', 'sent === undefined ? stands : sent', 'const noteAfter'],
  ['56 dto: from may be any text', D, '  @IsDay()\n  from!: string;', '  @IsString()\n  from!: string;', 'class MovePlanDayDto'],
  ['57 dto: a list without its version', D, 'value === undefined ? add.exercises !== undefined : value !== null', 'value === undefined ? false : value !== null', 'class AddPlanDayDto'],
  ['58 dto: null as no list', D, '  @UnlessLeftOut()\n  @IsExerciseList()', '  @IsOptional()\n  @IsExerciseList()', 'class AddPlanDayDto'],
  ['59 can without the two', S, "'undo', 'move', 'add']", "'undo']", 'can: ['],
  ['60 move answers 201', C, '@HttpCode(200)', '@HttpCode(201)', "@Post('move')"],
];
it('breaks', () => {
  const [out, from]: [string[], number] = [[], Date.now()];
  const [at, of] = [1, 2];
  for (const [name, file, text, to, after] of BREAKS.filter(([n]) => at + of > 0 && /^(00|01|02|31|33) /.test(n))) {
    if (Date.now() - from > 21.5 * 60_000) { out.push(`● BREAK ${name}: NOT RUN, no time left`); continue; }
    const old = readFileSync(file, 'utf8');
    const start = after ? old.indexOf(after) : 0;
    const i = start < 0 ? -1 : old.indexOf(text, start);
    if (i < 0) { out.push(`● BREAK ${name}: NOT APPLIED`); continue; }
    writeFileSync(file, old.slice(0, i) + to + old.slice(i + text.length));
    let json = '';
    const specs = ['test/rls/plan-days-move-be.spec.ts'];
    if (/^(00|24|25|59)/.test(name)) specs.push('test/rls/plan-days-read-be.spec.ts');
    try {
      json = execFileSync('npx', ['jest', '--config', 'jest.rls.config.js', '--json', '--runInBand', ...specs],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 });
    } catch (e) { json = String((e as { stdout?: string }).stdout ?? ''); }
    writeFileSync(file, old);
    let line = 'NO RESULT';
    try {
      const r = JSON.parse(json.slice(json.indexOf('{"num')));
      const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) =>
        t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 70)));
      line = `${red.length} red, ${r.numPassedTests} green: ${red.join(' || ')}`;
      if (r.numRuntimeErrorTestSuites) line = 'SUITE DID NOT RUN ' + line;
    } catch { /* the line says it */ }
    out.push(`● BREAK ${name} [${Math.round((Date.now() - from) / 1000)}s]: ${line}`);
  }
  throw new Error('\n' + out.join('\n'));
}, 1500000);
