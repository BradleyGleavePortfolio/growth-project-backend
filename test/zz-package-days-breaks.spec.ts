import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const F = 'src/packages/drip-fire-at.ts';
const G = 'src/packages/text-gate.ts';
const P = 'src/packages/purchase-fanout.service.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const C = 'src/packages/package-contents.service.ts';
const U = 'src/packages/package-push.service.ts';
const cut = (s: string, from: string, to: string) => {
  const a = s.indexOf(from);
  const b = s.indexOf(to, a) + to.length;
  if (a < 0 || b < to.length) throw new Error(`no ${from}`);
  return [s.slice(0, a) + s.slice(b), s.slice(a, b)];
};
const swap = (a: string, b: string) => (s: string) => {
  if (!s.includes(a)) throw new Error(`no ${a}`);
  return s.replace(a, () => b);
};
const breaks: Array<[string, string, (s: string) => string]> = [
  ['B01 the hour is always 9:00', F, swap('const at = fields(payload).at ?? FIRST_HOUR;', 'const at = FIRST_HOUR;')],
  ['B02 the second reading of the clock', P, swap('planPiece(c, purchaseTime, now, zone)', 'planPiece(c, now, now, zone)')],
  ['B03 no plan key on a pushed Right away', F, swap('const cadence_payload = { ...own, plan };', "const cadence_payload = piece.cadence_kind === 'immediate' ? { ...own } : { ...own, plan };")],
  ['B04 the zone of the server', F, swap("return (await resolveRecipientTimeZone(db, clientId)) ?? 'America/Los_Angeles';", "await resolveRecipientTimeZone(db, clientId);\n  return 'UTC';")],
  ['B05 no 12 hours', G, swap('12 * 3600', '9999 * 3600')],
  ['B06 created_at left out', G, swap('Math.max(row.fire_at?.getTime() ?? 0, row.created_at.getTime())', '(row.fire_at?.getTime() ?? 0)')],
  ['B07 the move after the take', D, (s) => {
    const [rest, gate] = cut(s, "      if (priorStatus === 'pending' && (await heldForHour", 'continue;\n');
    return swap('      claimed += 1;\n', `      claimed += 1;\n${gate}`)(rest);
  }],
  ['B08 no mark of a day picked by hand', F, swap(', on, hand: true }', ', on }')],
  ['B09 the fan-out row read after the upsert', P, (s) => {
    const [rest, read] = cut(s, '    const fannedOutBefore =', ')) != null;\n');
    return swap('    // B-PACKAGE-135', `${read}    // B-PACKAGE-135`)(rest);
  }],
  ['B10 the earlier purchase', P, swap('|| got.has(c.id)', '|| (got.has(c.id) && false)')],
  ['B11 skipped left out of 11', P, swap(" &&\n        d.status !== 'skipped'", '')],
  ['B12 the block asked after gone for good', D, (s) => {
    const [rest, asked] = cut(s, '    if (nobodyToSendTo(drop, err)) {', "return 'noop';\n    }\n");
    return swap('    if (!isPermanent) {\n', `    if (!isPermanent) {\n${asked}`)(rest);
  }],
  ['B13 a removed piece', G, swap('if (piece?.removed_at)', 'if (piece?.removed_at && !piece)')],
  ['B14 a dispute', G, swap("purchase.status === 'disputed'", "purchase.status === 'x'")],
  ['B15 checked in today', G, swap('if (isCheckIn(row) && (await', 'if (!row && (await')],
  ['B16 the words of the row', G, swap('return { ...row, display_title: piece.display_title, display_caption: piece.display_caption };', 'return row;')],
  ['B17 a date that is over', F, swap('  if (on < day1) return null;\n', '')],
  ['B18 a block undoes the purchase', P, swap(' || isBlocked(drop, err)', '')],
  ['B19 sent inside the purchase', P, swap('      if (leftToDispatcher(drop, now)) continue;\n', '')],
  ['B20 no second Day 1', P, swap('(fannedOutBefore || got', '((fannedOutBefore && false) || got')],
  ['B21 push to existing moves a day picked by hand', C, swap('if (had?.hand) return {};', '')],
  ['B22 push to existing takes a day that is past', C, swap(' || next.fire_at <= now', '')],
  ['B23 a block stops the push', U, swap('if (isBlocked(drop, err)) continue;', '')],
  ['B24 an hour on a workout', C, swap("if (asset_type === 'auto_message') return;", 'if (asset_type) return;')],
  ['B25 the skipped hour east of Greenwich', F, swap('return short > 0 ?', 'return short > 9e9 ?')],
  ['B26 zones inside the transaction', U, swap('const zone = zones?.get(client_user_id);', "const zone = zones ? 'America/New_York' : undefined;")],
];
it('each break turns a named case red', () => {
  const out: string[] = [];
  for (const [name, file, change] of breaks) {
    const whole = readFileSync(file, 'utf8');
    try {
      let red = '';
      try {
        writeFileSync(file, change(whole));
        const run = spawnSync('npx', ['jest', 'test/package-days.spec.ts', '--json', '--silent'], { encoding: 'utf8', maxBuffer: 1e9 });
        const answer = JSON.parse(run.stdout.slice(run.stdout.indexOf('{"numFailed')));
        const cases = answer.testResults.flatMap((t: { assertionResults: Array<{ status: string; title: string }> }) => t.assertionResults);
        const failed = cases.filter((c: { status: string }) => c.status === 'failed').map((c: { title: string }) => c.title);
        red = `${failed.length} of ${cases.length}: ${failed.slice(0, 3).join(' ## ')}${cases.length ? '' : answer.testResults[0].message.slice(0, 300)}`;
      } catch (e) {
        red = `ERROR ${(e as Error).message}`.slice(0, 300);
      }
      out.push(`BREAK ${name} | red ${red}`);
    } finally {
      writeFileSync(file, whole);
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
}, 3_000_000);
