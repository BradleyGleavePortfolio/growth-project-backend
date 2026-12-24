// Scratch for the lane only, never committed to the branch: each undo of the change, one at a time.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const SRC = 'src/checkout/dispute-won-alert.service.ts';
const PAGE = 'docs/runbooks/money-alerts.md';
const UNIT = 'test/dispute-won-alert.spec.ts';
const LIVE = 'test/money-webhook-regrant.live.spec.ts';
const WAIT = "    if (isPending(sale) && !(daily && +daily - +wonAt(dispute) >= PENDING_LIMIT_MS)) return;\n";
const undos: Array<[string, string, string, string, string[]]> = [
  ['P1 no wait while a transfer is pending', SRC, WAIT, '', [UNIT, LIVE]],
  ['P1 pending counts as held in shareOf, and no wait', SRC, '|| isPending(sale)) return { is', ') return { is', [UNIT]],
  ['P1 two days', SRC, '= 3 * DAY_MS', '= 2 * DAY_MS', [UNIT]],
  ['P1 four days', SRC, '= 3 * DAY_MS', '= 4 * DAY_MS', [UNIT]],
  ['P1 waits for ever', SRC, '!(daily && +daily - +wonAt(dispute) >= PENDING_LIMIT_MS)', 'true', [UNIT]],
  ['P1 from the first closing also after a loss', SRC, '(d.ledger_reversed ? null : d.closed_at)', 'd.closed_at', [UNIT]],
  ['P1 from the last write of the row, not the closing', SRC, '(d.ledger_reversed ? null : d.closed_at) ?? d.updated_at', 'd.updated_at', [UNIT]],
  ['P2 still owed goes out from a notice too', SRC, " || share.is === 'owed')) return;", ')) return;', [UNIT, LIVE]],
  ['P3 no purchase id in step 1', SRC, ' (purchase ${purchaseId})', '', [UNIT, LIVE]],
  ['P3 the amount of the dispute for what is owed', SRC, 'share.total ?? amount', 'amount', [UNIT, LIVE]],
  ['P4 the id only without a name', SRC, '`${name}. The coach id is ${coach.id}.`', 'name', [UNIT, LIVE]],
  ['P6a the refunded part is ignored', SRC, 'refunded_cents: sale.refunded_cents,', 'refunded_cents: 0,', [UNIT]],
  ['P6b one dispute that throws stops the next', SRC, 'await this.tellOne(email, dispute, daily).catch(failed);', 'await this.tellOne(email, dispute, daily);', [UNIT]],
  ['P6c any text is an address', SRC, 'const to = ownerAlertEmail();', "const to = process.env.OWNER_ALERT_EMAIL ?? '';", [UNIT]],
  ['P3 page without the id', PAGE, '   purchase id from the email behind it, and the amount', '   purchase, and the amount', [UNIT]],
  ['P4 page without the id search', PAGE, 'search for the coach id from the email. Open', 'ask the coach. Open', [UNIT]],
  ['P5 page: balance too low', PAGE, '**Add to balance**', 'the button', [UNIT]],
  ['P5 page: the account cannot take transfers', PAGE, '   - **The account cannot take transfers:** ask the coach to finish **Get paid** in the app. Then start again at step 1.\n', '', [UNIT]],
];
const url = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
it('every undo turns a case red', () => {
  const out: string[] = [];
  const green: string[] = [];
  for (const [name, file, from, to, specs] of undos) {
    const was = readFileSync(file, 'utf8');
    if (was.split(from).length !== 2) throw new Error(`no single match: ${name}`);
    writeFileSync(file, was.replace(from, () => to));
    try {
      for (const spec of specs) {
        spawnSync('npx', ['jest', spec, '--runInBand', '--json', '--outputFile=/tmp/undo.json'], {
          env: { ...process.env, MWB3_TEST_DATABASE_URL: url, NODE_ENV: 'test' },
          encoding: 'utf8',
        });
        const r = JSON.parse(readFileSync('/tmp/undo.json', 'utf8'));
        writeFileSync('/tmp/undo.json', '{}');
        const red = r.testResults
          .flatMap((t: any) => t.assertionResults)
          .filter((t: any) => t.status === 'failed')
          .map((t: any) => t.title);
        out.push(`UNDO|${name}|${spec.includes('live') ? 'live' : 'unit'}|${red.length} of ${r.numTotalTests}|${red.join(' ## ')}`);
        if (red.length === 0) green.push(`${name} ${spec}`);
      }
    } finally {
      writeFileSync(file, was);
    }
  }
  process.stdout.write(`\n${out.join('\n')}\n`);
  expect(green).toEqual([]);
}, 1_200_000);
