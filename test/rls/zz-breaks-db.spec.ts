const V = 'src/workout-builder/plan-days.service.ts';
const D = 'src/workout-builder/plan-days.dto.ts';
const S = ['test/rls/plan-days-save-be.spec.ts'];
const WRONG = 'every request outside them is 400';
const MANY = 'goes on to the days';
const cases = [
  ['also: null is no list', D, "  @ValidateIf((_day, value) => value !== undefined)\n  @IsArray()\n  @ArrayMaxSize(200)\n  @ArrayUnique()", '  @IsOptional()\n  @IsArray()\n  @ArrayMaxSize(200)\n  @ArrayUnique()', S, WRONG],
  ['also: 200 at most', D, '  @ArrayMaxSize(200)\n  @ArrayUnique()\n', '  @ArrayUnique()\n', S, WRONG],
  ['also: none twice', D, '  @ArrayUnique()\n', '', S, WRONG],
  ['also: ids', D, "  @IsUUID('all', { each: true })\n", '', S, WRONG],
  ['also: not this day', V, "    if (also.includes(id)) throw new BadRequestException('also: holds the day of the path itself');\n", '', S, WRONG],
  ['every day is locked', V, '"id" = ANY(${ids}::text[])', '"id" = ${id}', S, 'two at once'],
  ["only this client's days", V, 'where: { id: { in: ids }, client_id: clientId },', 'where: { id: { in: ids } },', S, MANY],
  ['the look at the access below the lock', V, '      await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);\n', '', S, 'moves to another coach'],
  ['a repeated key names the later days', V, '[id, ...knows.map((d) => d.id)]', '[id]', S, MANY],
  ['finished stays', V, 'if (d.completed_at || d.skipped_at', 'if (d.skipped_at', S, MANY],
  ['left out stays', V, 'd.skipped_at || !d.snapshot', '!d.snapshot', S, MANY],
  ['without a copy stays', V, '|| !d.snapshot || !readable', '|| !readable', S, MANY],
  ['damaged stays', V, '!d.snapshot || !readable) continue', '!d.snapshot) continue', S, MANY],
  ['its own note stays', V, '{ ...change, note: stands.note }', 'change', S, MANY],
  ['the audit row counts the days', V, 'days: changed.length', 'days: 1', S, MANY],
  ['stayed is the rest', V, 'also.filter((other) => !changed.includes(other))', '[]', S, MANY],
  ['a note alone keeps the exercises', V, `COALESCE(w."rows", s."exercises_json")`, `w."rows"`, S, 'a note alone keeps'],
  ['the edited day is the one answered', V, 'FROM saved WHERE "assignment_id" = ${id}`', 'FROM saved WHERE "assignment_id" <> ${id}`', S, MANY],
  ['can: later', V, "can: ['save', 'later']", "can: ['save']", ['test/rls/plan-days-read-be.spec.ts'], 'every kind of plan'],
];
it('undone once each', () => {
  require('../breaks.js')(cases, 'jest.rls.config.js');
}, 1_500_000);
