// Throwaway: undoes one part at a time and lists the cases that turn red. Never merge.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const L = 'src/scheduling/scheduling-session-lifecycle.service.ts';
const V = 'src/scheduling/scheduling-session.view.ts';
const B = 'src/notifications/emitters/booking.emitter.ts';
const D = 'src/scheduling/dto/scheduling.dto.ts';
const P = 'src/notifications/push/push-delivery.service.ts';
const live = !!process.env.TEST_DATABASE_URL;
const UNIT: Array<[string, string, Array<[string, string]>]> = [
  ['start the coach saw, first look', L, [['    assertExpectedStart(existing, dto.expected_start_at);\n    const isClient', '    const isClient']]],
  ['start the coach saw, under the lock', L, [['        if (current) assertExpectedStart(current, dto.expected_start_at);\n', '']]],
  ['365 days (back to 120)', L, [['        // S-AVAIL-122, SESSIONS-ROW-BE: a coach', '        assertWithinBookingWindow(start, now);\n        // S-AVAIL-122, SESSIONS-ROW-BE: a coach']]],
  ['series_id out of view', V, [['client, series_id, ...base }', 'client, ...base }'], ['!!series_id', '!!row.series_id']]],
  ['repeats always false', V, [['repeats: !!series_id', 'repeats: !!series_id && false']]],
  ['later start in point 5', L, [['        start_at: { gte: start_at },\n', '']]],
  ['the coach in the read of point 5', L, [['        coach_id,\n        client_id,\n        series_id,\n        status', '        client_id,\n        series_id,\n        status']]],
  ['the client in the read of point 5', L, [['        client_id,\n        series_id,\n        status', '        series_id,\n        status']]],
  ['the row in the read of point 5', L, [['        series_id,\n        status', '        status']]],
  ['holds time in the read of point 5', L, [['        series_id,\n        status: { in: [...OCCUPYING_SESSION_STATUSES] },', '        series_id,']]],
  ['one notice (one for each)', L, [['    if (client_id) {\n      await this.bookingEmitter.emitCancelled({', '    if (client_id) for (const _ of cancelled) {\n      await this.bookingEmitter.emitCancelled({']]],
  ['the words for several', L, [['several: cancelled.length > 1', 'several: false']]],
  ['several also for one', L, [['several: cancelled.length > 1', 'several: true']]],
  ['own session moved, under the lock', L, [['      if (!sameInterval(current, existing)) throw sessionMoved();\n      const seen', '      const seen']]],
  ['audit and copies', L, [['    await this.finishCancels(actor, cancelled, reason);\n    return own;', '    return own;']]],
  ['coach accounts only', L, [["dto.following !== undefined && actor.role !== 'coach'", "dto.following !== undefined && !actor.role"]]],
  ['a class of its own', D, [['export class CancelThisSessionDto', 'class Unused'], ['export class CancelSessionDto {', 'export class CancelSessionDto {\n  @IsOptional()\n  @IsBoolean()\n  following?: boolean;\n'], ['// S-SCHED-3 (B-634-1): approve carries', 'export class CancelThisSessionDto extends CancelSessionDto {}\n// S-SCHED-3 (B-634-1): approve carries']]],
  ['busy words for the coach', L, [["            asks === 'coach'\n", "            asks !== asks\n"]]],
  ['busy words for the client', L, [["            asks === 'coach'\n", "            asks === asks\n"]]],
  ['cut the kind', B, [['  if (what.length > room) {', '  if (what.length > 999) {']]],
  ['the flag on its way to the lock screen', B, [['          ...(args.severalCancelled ? { severalCancelled: true } : {}),\n', '']]],
  ['the flag kept by the sender', P, [['    ...(o.severalCancelled === true ? { severalCancelled: true } : {}),\n', '']]],
];
const LIVE: typeof UNIT = [
  ['all or none (one after another, no transaction)', L, [
    ['const { own, cancelled } = await this.runBookingTx(coach_id, actor.role, async (tx) => {', 'const { own, cancelled } = await (async (tx: Tx) => {'],
    ['      const rows = await tx.coachingSession.updateManyAndReturn({\n        where,\n        data: { status: \'canceled\', ended_at: new Date(), end_reason: reason },\n      });\n      const own', '      const rows: CoachingSession[] = [];\n      for (const s of seen)\n        rows.push(\n          ...(await tx.coachingSession.updateManyAndReturn({\n            where: { ...where, id: s.id },\n            data: { status: \'canceled\', ended_at: new Date(), end_reason: reason },\n          })),\n        );\n      const own'],
    ['cancelled: rows.map((row) => ({ from: status(row), row })) };\n    });', 'cancelled: rows.map((row) => ({ from: status(row), row })) };\n    })(this.prisma);'],
  ]],
];
const specs = live
  ? ['--config', 'jest.rls.config.js', 'test/rls/session-series-rls.spec.ts']
  : ['test/session-series.spec.ts', 'test/booking-lock-screen-push.spec.ts'];
const out: string[] = [];
it.each(live ? LIVE : UNIT)('undo: %s', (name, file, pairs) => {
  const was = readFileSync(file, 'utf8');
  let now = was;
  for (const [a, b] of pairs) {
    if (now.split(a).length !== 2) throw new Error(`UNDO ${name}: not found once: ${a}`);
    now = now.replace(a, () => b);
  }
  writeFileSync(file, now);
  try {
    const r = spawnSync('npx', ['jest', ...specs, '--silent', '--forceExit'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const text = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● /.test(l)).map((l) => l.trim()))];
    const ts = text.split('\n').filter((l) => /error.*TS\d+/.test(l)).slice(0, 3);
    out.push(`UNDO ${name}: ${red.length} red\n${[...red, ...ts].map((l) => `   UNDO> ${l}`).join('\n')}`);
  } finally {
    writeFileSync(file, was);
  }
}, 300_000);
afterAll(() => {
  throw new Error(`\n${out.join('\n')}\n`);
});
