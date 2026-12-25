/** Throwaway: each changed line undone once, the live cases of the change run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const [EDITS, SERVICE, DTO, ROUTE] = ['plan-day-edits', 'plan-days.service', 'plan-days.dto', 'plan-days.controller'].map((f) => `src/workout-builder/${f}.ts`);
const ARGS: string[] = ['--config', 'jest.rls.config.js', '--testTimeout=60000', '--forceExit', 'test/rls/plan-days-save-be.spec.ts', 'test/rls/plan-days-read-be.spec.ts', '-t', 'taken back|in week 2'];
const UNDONE: [string, string, string, string][] = [
  ["d1 at least one id", DTO, "  @ArrayMinSize(1)\n  @ArrayMaxSize(201)", "  @ArrayMaxSize(201)"],
  ["d2 no more than 201", DTO, "  @ArrayMaxSize(201)\n", ""],
  ["d3 201, not 200", DTO, "@ArrayMaxSize(201)", "@ArrayMaxSize(200)"],
  ["d4 each id once", DTO, "  @ArrayUnique()\n  @IsUUID('all', { each: true })\n  ids!", "  @IsUUID('all', { each: true })\n  ids!"],
  ["d5 ids are ids", DTO, "  @IsUUID('all', { each: true })\n  ids!", "  ids!"],
  ["d6 the change is an id", DTO, "  @IsUUID('all')\n  change_id!", "  @IsOptional()\n  change_id!"],
  ["d7 a list", DTO, "  @IsArray()\n  @ArrayMinSize(1)\n  @ArrayMaxSize(201)", "  @ArrayMinSize(1)\n  @ArrayMaxSize(201)"],
  ["d8 200, not 201", ROUTE, "  @HttpCode(200)\n", ""],
  ["d9 the key", ROUTE, "    @Body() body: UndoPlanDaysDto,\n    @RequiredIdempotencyKey() key: string,", "    @Body() body: UndoPlanDaysDto,\n    @Param('clientId') key: string,"],
  ["d10 the client is an id", ROUTE, "    @Param('clientId', new ParseUUIDPipe()) clientId: string,\n    @Body() body: UndoPlanDaysDto,", "    @Param('clientId') clientId: string,\n    @Body() body: UndoPlanDaysDto,"],
  ["d11 who asked, for the audit", ROUTE, "undo(req.user, clientId, body, key, auditContext(req))", "undo(req.user, clientId, body, key, { ip: null, userAgent: null })"],
  ["d12 the read names it", SERVICE, "'later', 'undo'", "'later'"],
  ["d13 the first look at the access", SERVICE, "    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);\n    // Every day", "    // Every day"],
  ["d14 the key of the change itself", SERVICE, "    if (key === change_id) throw new BadRequestException('change_id: is the key of this request');\n", ""],
  ["d15 the same key again", SERVICE, "      if (known.length > 0) return known.map((d) => d.id);\n", ""],
  ["d16 a finished day", SERVICE, "!d || d.completed_at || d.skipped_at", "!d || d.skipped_at"],
  ["d17 one left out", SERVICE, "!d || d.completed_at || d.skipped_at", "!d || d.completed_at"],
  ["d18 a damaged one", SERVICE, "whole ? takenBack(day, change_id, by) : null", "takenBack(day, change_id, by)"],
  ["d19 one that is not on this plan", SERVICE, "        if (!d || d.completed_at || d.skipped_at) return [];", "        if (d!.completed_at || d!.skipped_at) return [];"],
  ["d20 nothing to take back", SERVICE, "      if (days.length === 0) return [];\n", ""],
  ["d21 a note alone writes no exercises", SERVICE, "rows: next.rows === day.rows ? undefined : next.rows", "rows: next.rows"],
  ["d22 the day's note only where it changed", SERVICE, "days.filter(({ day, next }) => next.note !== day.note)", "days.filter(() => true)"],
  ["d23 the day's note", SERVICE, "          data: { client_note: next.note },", "          data: {},"],
  ["d24 the write", SERVICE, "      await this.writeDays(tx, writes, days[0].id);\n", ""],
  ["d25 audit: the key of the undo", SERVICE, "          change_id: key,\n          days: days.length,", "          change_id,\n          days: days.length,"],
  ["d26 audit: how many", SERVICE, "          change_id: key,\n          days: days.length,", "          change_id: key,\n          days: ids.length,"],
  ["d27 audit: that it is an undo", SERVICE, "          undo: true,\n", ""],
  ["d28 audit: the exercises", SERVICE, "const exercises = writes.some((w) => w.rows);", "const exercises = true;"],
  ["d29 audit: the note", SERVICE, "note: notes.length > 0,", "note: true,"],
  ["d30 the lists in the order asked for", SERVICE, "back: ids.filter(went)", "back"],
  ["d31 what stayed", SERVICE, "stayed: ids.filter((id) => !went(id))", "stayed: []"],
  ["d32 the lock", SERVICE, "      ORDER BY \"id\" FOR UPDATE`;", "      ORDER BY \"id\"`;"],
  ["d33 the look below the lock", SERVICE, "    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);\n    return tx", "    return tx"],
  ["d34 only this client's", SERVICE, "where: { id: { in: ids }, client_id: clientId },\n      select: WEEK_DAY,\n    });\n  }", "where: { id: { in: ids } },\n      select: WEEK_DAY,\n    });\n  }"]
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
