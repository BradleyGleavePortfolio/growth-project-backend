/** Seat LO round 1 on #1451: each part undone in a copy of the repository; the change's own live file must go red. Never merged. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const COPY = '/tmp/lo-1451-copy';
const say = (...x: unknown[]) => process.stdout.write(`LO1451 ${x.map((v) => JSON.stringify(v)).join(' ')}\n`);
type Cut = [file: string, from: string, to: string];

const ORDER = 'src/weight/weight-order.ts';
const COACH = 'src/coach/coach.service.ts';
const BRIEF = 'src/coach/brief/coach-brief.service.ts';
const CARD = 'src/admin/reports/transformation-scorecard.service.ts';
const DIGEST = 'src/notifications/digest.service.ts';
const old = (file: string, was: 'OLDEST' | 'NEWEST', to: string): Cut => [file, `orderBy: WEIGH_INS_${was}_FIRST,`, `orderBy: ${to},`];
const asc = "{ date: 'asc' }";
const desc = "{ date: 'desc' }";

const history: Cut = old('src/weight/weight.service.ts', 'OLDEST', asc);
const prior: Cut = old('src/weight/weight.service.ts', 'NEWEST', desc);
const ai14: Cut = old('src/ai/client-ai-context.service.ts', 'OLDEST', asc);
const ai90: Cut = old('src/ai/context/client-context.service.ts', 'OLDEST', asc);
const roman: Cut = old('src/roman/context/roman-client-context.service.ts', 'OLDEST', asc);
const romanHistory: Cut = ['src/roman/memory/roman-timeline.reader.ts', "${source.logged_at ?? ''}|", ''];
const accountExport: Cut = old('src/users/account.service.ts', 'OLDEST', "{ id: 'asc' }");
const dataExport: Cut = ['src/data-export/data-export.service.ts', "{ orderBy: [{ date: 'asc' }, { logged_at: 'asc' }, { id: 'asc' }] },", '{},'];
const list: Cut = [COACH, 'orderBy: WEIGH_INS_NEWEST_FIRST,\n            take: 100,', `orderBy: ${desc},\n            take: 100,`];
const file: Cut = [COACH, 'date: { gte: thirtyDaysAgo } },\n              orderBy: WEIGH_INS_NEWEST_FIRST,', `date: { gte: thirtyDaysAgo } },\n              orderBy: ${desc},`];
const timeline: Cut = old('src/timeline/timeline.service.ts', 'NEWEST', "[{ date: 'desc' }, { logged_at: 'desc' }]");
const alertsOrder: Cut = [COACH, "...WEIGH_INS_NEWEST_FIRST],\n        select: { user_id: true, date: true, weight_lbs: true }", "{ date: 'desc' }],\n        select: { user_id: true, date: true, weight_lbs: true }"];
const boardOrder: Cut = [COACH, "...WEIGH_INS_NEWEST_FIRST],\n        select: { user_id: true, weight_lbs: true, date: true }", "{ date: 'desc' }],\n        select: { user_id: true, weight_lbs: true, date: true }"];
const alertsDay: Cut = [COACH, 'newestOfEachDay(allRecentWeightLogs)', 'allRecentWeightLogs'];
const boardDay: Cut = [COACH, 'newestOfEachDay(recentWeightLogs)', 'recentWeightLogs'];
const sql = 'ORDER BY "date" DESC, "logged_at" DESC, "id" DESC';
const briefDay: Cut = [BRIEF, sql, 'ORDER BY "logged_at" DESC, "id" DESC'];
const briefTime: Cut = [BRIEF, sql, 'ORDER BY "date" DESC, "id" DESC'];
const briefId: Cut = [BRIEF, sql, 'ORDER BY "date" DESC, "logged_at" DESC'];
const briefAhead: Cut = [BRIEF, `AND "date" <= (now() AT TIME ZONE 'UTC' + interval '14 hours')::date`, ''];
const cardFirst: Cut = old(CARD, 'OLDEST', asc);
const cardLast: Cut = old(CARD, 'NEWEST', desc);
const weekly: Cut = old(DIGEST, 'OLDEST', "[{ date: 'asc' }, { logged_at: 'asc' }]");
const daily: Cut = old(DIGEST, 'NEWEST', "[{ date: 'desc' }, { logged_at: 'desc' }]");
const constant = (line: string): Cut => [ORDER, `  ${line},\n`, ''];
const otherClient: Cut = [ORDER, 'row.user_id !== rows[i - 1]?.user_id || row.date.getTime() !== rows[i - 1].date.getTime()', 'row.date.getTime() !== rows[i - 1]?.date.getTime()'];

const SAID = 'what is said about the first and the last';
const SAME = 'three saved in the same moment';
const TREND = '3-day trend';
const BRIEFED = "the coach's brief compares";
const OWN = 'test/rls/weight-day-order-rls.spec.ts';
const PTM = 'test/ptm-heuristic.service.spec.ts';

const batches: [name: string, cuts: Cut[], red: string[], spec?: string][] = [
  ['control', [], []],
  ['readers one by one, alerts order, brief day', [history, ai14, ai90, romanHistory, accountExport, dataExport, list, file, timeline, alertsOrder, briefDay],
    ["the client's history", "the assistant's 14 days", "the coach assistant's 90 days", "Roman's history", 'the export of the account', 'the export of all data',
      "the coach's list: newest", "the coach's feed", "the coach's client page", "the client's timeline", 'goes on after any row', TREND, BRIEFED]],
  ["Roman's trend, dashboard order, brief time", [roman, boardOrder, briefTime], ["Roman's trend", SAID, TREND, BRIEFED]],
  ['the one before at a save, alerts day, brief id', [prior, alertsDay, briefId], [SAID, TREND, BRIEFED]],
  ['scorecard first, dashboard day, brief ahead', [cardFirst, boardDay, briefAhead], [SAID, TREND, BRIEFED]],
  ['scorecard last', [cardLast], [SAID]],
  ['digest weekly id, digest daily id', [weekly, daily], [SAID, SAME]],
  ['constant newest: no time', [constant("{ logged_at: 'desc' }")], ["the coach's list: newest", TREND]],
  ['constant newest: no id', [constant("{ id: 'desc' }")], ["the coach's list: newest", SAME]],
  ['constant oldest: no time', [constant("{ logged_at: 'asc' }")], ["the client's history"]],
  ['constant oldest: no id', [constant("{ id: 'asc' }")], ["the client's history", SAME]],
  ['trend behind the coach list by day alone', [old('src/ptm/ptm-heuristic.service.ts', 'NEWEST', desc)], ['day'], PTM],
];

function run(cuts: Cut[], spec = OWN): { red: string[]; total: number; tail: string } {
  const before = new Map<string, string>();
  for (const [f, from, to] of cuts) {
    const path = join(COPY, f);
    const text = readFileSync(path, 'utf8');
    if (!before.has(path)) before.set(path, text);
    if (text.split(from).length !== 2) throw new Error(`${f}: stands ${text.split(from).length - 1} times: ${from}`);
    writeFileSync(path, text.replace(from, () => to));
  }
  const out = '/tmp/lo-1451-out.json';
  writeFileSync(out, '{}');
  const env = { ...process.env };
  delete env.JEST_WORKER_ID;
  const r = spawnSync('npx', ['jest', '--config', spec === OWN ? 'jest.rls.config.js' : 'jest.config.js', spec, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`],
    { cwd: COPY, env, encoding: 'utf8', maxBuffer: 1 << 28 });
  for (const [path, text] of before) writeFileSync(path, text);
  const json = JSON.parse(readFileSync(out, 'utf8'));
  const all: { status: string; title: string }[] = (json.testResults ?? []).flatMap((t: { assertionResults: [] }) => t.assertionResults);
  return { red: all.filter((t) => t.status !== 'passed').map((t) => t.title), total: all.length, tail: `${r.stderr}`.slice(-600) };
}

describe('LO round 1 on 1451: each part undone once', () => {
  beforeAll(() => {
    mkdirSync(COPY, { recursive: true });
    for (const f of ['src', 'test', 'prisma', 'scripts', 'package.json', 'jest.config.js', 'jest.rls.config.js', 'babel.config.js', 'tsconfig.json']) {
      execFileSync('cp', ['-r', join(ROOT, f), COPY]);
    }
    symlinkSync(join(ROOT, 'node_modules'), join(COPY, 'node_modules'));
  }, 120_000);

  it.each(batches)('%s', (name, cuts, want, spec) => {
    const { red, total, tail } = run(cuts, spec);
    say('break', name, `${red.length} of ${total} red`, red);
    if (!total) say('no tests', tail);
    expect(total).toBeGreaterThan(10);
    if (!cuts.length) expect(red).toEqual([]);
    expect(want.filter((w) => !red.some((t) => t.includes(w)))).toEqual([]);
  }, 240_000);

  it('MEASURE, no verdict: the "other client" half of newestOfEachDay, undone five times', () => {
    const seen = Array.from({ length: 5 }, () => run([otherClient]).red);
    say('other client undone, five runs', seen);
    expect(seen).toHaveLength(5);
  }, 600_000);
});
