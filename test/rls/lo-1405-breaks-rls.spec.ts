import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

/** Each break: file, what stands there, what stands there instead, and the suites that must turn red. */
type Break = [string, string, string, string, string[]];
const R = 'src/packages/asset-resolvers/auto-message.resolver.ts';
const W = 'src/packages/message-words.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const P = 'src/packages/package-push.service.ts';
const F = 'src/packages/purchase-fanout.service.ts';
const C = 'src/packages/package-contents.service.ts';
const K = 'src/checkout/checkout.service.ts';
const words = 'test/package-message-words.spec.ts';
const ring = 'test/package-one-ring.spec.ts';
const lists = ['test/checkout-buyer-drops.spec.ts', 'test/thank-you.ssr.spec.ts'];
void [R, W, D, P, F, C, K, words, ring, lists];

const redOf = (config: string, suites: string[]) => {
  const out = `/tmp/lo-break-${Math.random().toString(36).slice(2)}.json`;
  spawnSync('npx', ['jest', '--config', config, ...suites, '--runInBand', '--json', `--outputFile=${out}`, '--silent'], {
    env: { ...process.env, JEST_WORKER_ID: undefined } as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const red = r.testResults.flatMap((t: { assertionResults: Array<{ status: string; fullName: string }> }) =>
    t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName),
  );
  return { total: r.numTotalTests as number, broken: r.numRuntimeErrorTestSuites as number, red: red as string[] };
};
const tryBreaks = (config: string, breaks: Break[]) => {
  const lines: string[] = [];
  const missed: string[] = [];
  for (const [name, file, from, to, suites] of breaks) {
    const good = readFileSync(file, 'utf8');
    if (good.split(from).length !== 2) {
      missed.push(`${name}: the text stands ${good.split(from).length - 1} times`);
      continue;
    }
    writeFileSync(file, good.replace(from, () => to));
    try {
      const { total, broken, red } = redOf(config, suites);
      lines.push(`BREAK ${name}: ${red.length} red of ${total}${broken ? `, ${broken} suites did not start` : ''} | ${red[0] ?? '-'}`);
      if (red.length === 0 || broken) missed.push(name);
    } finally {
      writeFileSync(file, good);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return missed;
};

jest.setTimeout(20 * 60_000);
it('live: no key for the chat, and the archived client back on the list, each turn a named case red', () => {
  const missed = tryBreaks('jest.rls.config.js', [
    ['live, no key for the chat', R, 'client_message_id: input.scheduledDropId ?? undefined', 'client_message_id: undefined', ['test/rls/package-words-rls.spec.ts']],
    ['live, an archived client waits', 'src/messaging/unanswered.ts', ' AND u."archived_at" IS NULL AND w."count" > 0', ' AND w."count" > 0', ['test/rls/unanswered-rls.spec.ts']],
  ]);
  expect(missed).toEqual([]);
});
