// Throwaway of review seat LS: undoes one part at a time and lists what turns red. Never merge.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const L = 'src/scheduling/scheduling-session-lifecycle.service.ts';
const V = 'src/scheduling/scheduling-session.view.ts';
const UNIT: Array<[string, string, Array<[string, string]>]> = [
  ['1 start seen, under the lock', L, [['        if (current) assertExpectedStart(current, dto.expected_start_at);\n', '']]],
  ['2 365 back to 120', L, [['        // S-AVAIL-122, SESSIONS-ROW-BE: a coach', '        assertWithinBookingWindow(start, now);\n        // S-AVAIL-122, SESSIONS-ROW-BE: a coach']]],
  ['3 later start', L, [['        start_at: { gte: start_at },\n', '']]],
  ['4 the coach in the read', L, [['        coach_id,\n        client_id,\n        series_id,\n        status', '        client_id,\n        series_id,\n        status']]],
  ['5 series_id out of the view', V, [['client, series_id, ...base }', 'client, ...base }'], ['!!series_id', '!!row.series_id']]],
  ['6 one notice', L, [['    if (client_id) {\n      await this.bookingEmitter.emitCancelled({', '    if (client_id) for (const _ of cancelled) {\n      await this.bookingEmitter.emitCancelled({']]],
  ['7 own gone: no throw', L, [['      if (!own) throw stateChanged();\n', '']]],
  ['8 status under the lock', L, [['      if (current?.status !== existing.status) throw stateChanged();\n', '      if (!current) throw stateChanged();\n']]],
  ['9 both 7 and 8', L, [['      if (!own) throw stateChanged();\n', ''], ['      if (current?.status !== existing.status) throw stateChanged();\n', '      if (!current) throw stateChanged();\n']]],
  ['10 the status it had, in the audit row', L, [['from.get(row.id) ?? existing.status', 'existing.status']]],
  ['11 expected start of the cancel, first look, with following', L, [['    assertExpectedStart(existing, dto.expected_start_at);\n    if (dto.following)', '    if (!dto.following) assertExpectedStart(existing, dto.expected_start_at);\n    if (dto.following)']]],
  ['12 reason on every row', L, [["data: { status: 'canceled', ended_at: new Date(), end_reason: reason },\n      });\n      const own", "data: { status: 'canceled', ended_at: new Date(), end_reason: null },\n      });\n      const own"]]],
  ['13 the lock itself', L, [['const { own, cancelled } = await this.runBookingTx(coach_id, actor.role, async (tx) => {', 'const { own, cancelled } = await this.prisma.$transaction(async (tx) => {']]],
];
const out: string[] = [];
it.each(UNIT)('undo: %s', (name, file, pairs) => {
  const was = readFileSync(file, 'utf8');
  let now = was;
  for (const [a, b] of pairs) {
    if (now.split(a).length !== 2) throw new Error(`UNDO ${name}: not found once: ${a}`);
    now = now.replace(a, () => b);
  }
  writeFileSync(file, now);
  try {
    const r = spawnSync('npx', ['jest', 'test/session-series.spec.ts', '--silent', '--forceExit'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const text = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    const red = [...new Set(text.split('\n').filter((l) => /^\s+● /.test(l)).map((l) => l.trim()))];
    const ts = text.split('\n').filter((l) => /error.*TS\d+|Tests:/.test(l)).slice(0, 3);
    out.push(`LSU ${name}: ${red.length} red\n${[...red.slice(0, 8), ...ts].map((l) => `   LSU> ${l}`).join('\n')}`);
  } finally {
    writeFileSync(file, was);
  }
}, 300_000);
afterAll(() => console.log(out.join('\n')));
