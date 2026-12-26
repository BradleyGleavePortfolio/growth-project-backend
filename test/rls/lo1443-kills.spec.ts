// Review seat LO, round 1: each condition undone alone in the source, and which named cases turn red.
import { spawnSync } from 'child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'fs';

const say = (label: string, v: unknown) => appendFileSync('/tmp/rls-suites/lo1443.txt', `LO ${label}: ${JSON.stringify(v)}\n`);
const T = 'test/community/safety/community-text-alert.spec.ts';
const P = 'test/space-photo-safety-alerts.spec.ts';
const X = 'test/community/safety/community-alert-wiring.spec.ts';
const L = 'test/rls/community-text-alert-rls.spec.ts';
const SAFETY = 'src/community/safety/community-safety.service.ts';
const PLACES = 'src/community/space-safety-alerts.ts';
const ALERTS = 'src/coach/coach-alerts.service.ts';
const INBOX = 'src/notifications/current-coach-inbox.ts';
type Edit = [file: string, from: string | RegExp, to: string];
const CALLERS = ['posts/community-posts', 'messages/community-messages', 'challenges/community-challenges'].map((f) => `src/community/${f}.service.ts`).concat('src/community/community.service.ts');
const KILLS: Array<[string, Edit[], string[], RegExp]> = [
  ['nothing undone', [], [T, P, X], /$^/],
  ['the lock, on Postgres', [[ALERTS, 'this.store({ ...input, id })', 'this.store(input)']], [L], /A: eight texts/],
  ['no limit of a day', [[ALERTS, 'if (last && last.created_at.getTime() >= since) return last;', '']], [T], /A: a second match/],
  ['the limit forgets a dismissed one', [[ALERTS, 'where: { coach_id: coachId, client_id: clientId, alert_type: alertType },', 'where: { coach_id: coachId, client_id: clientId, alert_type: alertType, acknowledged_at: null },']], [T], /A: it holds after the alert was dismissed/],
  ['role owner back in the team', [[PLACES, "user: { role: 'coach' },", "user: { role: { in: ['coach', 'owner'] } },"]], [T, P], /3: role owner/],
  ['a reader who left still reads', [[PLACES, '{ memberships: { some: { user_id: userId, ...TEAM } } }', '{ memberships: { some: { user_id: userId } } }']], [P], /6:/],
  ['the push is not asked again', [[INBOX, '(await placesLedBy(db, userId)).includes(link.slice(COACH_SPACE_ALERT_LINK.length))', 'true']], [P], /6:/],
  ['the block not read', [[SAFETY, 'if (!hidden.has(id))', 'if (hidden)']], [T], /4: nobody who leads/],
  ['the own coach lost', [[SAFETY, 'if (writer.coach_id) copies.set(writer.coach_id, undefined);', '']], [T], /1:/],
  ['the writer not taken out', [[SAFETY, 'copies.delete(posterId);', '']], [T], /4: never the writer/],
  ['no alert after the write, on every path', CALLERS.map((f): Edit => [f, /(if \(!replayed\) )?this\.safety\.alertOfText\(screen\);/g, '']), [T], /1:/],
  ['a refused text is silent', [[SAFETY, 'this.alertOfText(screen);\n      throw new UnprocessableEntityException(\n', 'throw new UnprocessableEntityException(\n']], [T], /9: .*a refused text alerts too/],
  ['another token', [[SAFETY, 'this.moduleRef?.get<AlertWriter>(COACH_ALERTS_SERVICE,', "this.moduleRef?.get<AlertWriter>(Symbol('x'),"]], [X, T], /10: it finds the one alert service/],
  ['safety kinds back in the list of TGP', [[ALERTS, 'alert_type: { notIn: [...SAFETY_ALERT_TYPES] },', '']], [P], /6b:/],
];

describe('LO 1443: undone one by one', () => {
  it.each(KILLS)('%s', (name, edits, specs, expected) => {
    const kept = new Map<string, string>();
    try {
      for (const [f, from, to] of edits) {
        const now = readFileSync(f, 'utf8');
        if (!kept.has(f)) kept.set(f, now);
        const next = typeof from === 'string' ? now.split(from).join(to) : now.replace(from, to);
        if (next === now) throw new Error(`nothing changed in ${f} for: ${name}`);
        writeFileSync(f, next);
      }
      const out = `/tmp/lo1443-${KILLS.findIndex(([k]) => k === name)}.json`;
      const { JEST_WORKER_ID: _w, ...env } = process.env;
      const live = specs.includes(L);
      spawnSync('npx', ['jest', '--config', live ? 'jest.rls.config.js' : 'jest.config.js', ...specs, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { env: env as any, stdio: 'ignore', timeout: 400_000 });
      const r = JSON.parse(readFileSync(out, 'utf8'));
      const red = r.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
      say(`undone: ${name}`, { passed: r.numPassedTests, red: red.length, broken: r.numRuntimeErrorTestSuites, named: red.slice(0, 14).map((t: string) => t.slice(0, 90)) });
      if (edits.length === 0) expect([red, r.numRuntimeErrorTestSuites]).toEqual([[], 0]);
      else expect(red.some((t: string) => expected.test(t))).toBe(true);
    } finally {
      for (const [f, text] of kept) writeFileSync(f, text);
    }
  }, 420_000);
});
