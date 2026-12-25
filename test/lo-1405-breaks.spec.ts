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
it('every part undone turns a named case red', () => {
  const all = redOf('jest.config.js', [words, ring, ...lists]);
  process.stdout.write(`BREAK nothing broken: ${all.red.length} red of ${all.total}\n`);
  const missed = tryBreaks('jest.config.js', [
    ['the first name read is kept for everybody', W, '  const client = await person();', '  const keep = globalThis as { lo?: Awaited<ReturnType<typeof person>> };\n  const client = (keep.lo ??= await person());', [words, ring]],
    ['the name put in as a replacement string', W, 'replaceAll(KEPT, () => name)', 'replaceAll(KEPT, name)', [words]],
    ['an address counts as a name', W, 'firstNameOf(realNameOrEmpty(client?.name, client?.email))', 'firstNameOf(client?.name)', [words]],
    ['no key for the chat', R, 'client_message_id: input.scheduledDropId ?? undefined', 'client_message_id: undefined', [ring]],
    ['no card', R, 'input.assetId === CHECK_IN', 'input.assetId === String(1)', [ring]],
    ['the second ring back at the tick', D, "if (drop.asset_type !== 'auto_message') {", 'if (drop.asset_type) {', [ring]],
    ['the second ring back at a push', P, "opts.notify && content.asset_type !== 'auto_message'", 'opts.notify', [ring]],
    ['the second ring back at the purchase', F, "      if (drop.asset_type === 'auto_message') continue;\n", '', [ring]],
    ['no piece on a second send of the tick', D, 'pieceId: drop.content_id,', 'pieceId: isResend ? null : drop.content_id,', [ring]],
    ['no piece on a second push', P, 'pieceId: drop.content_id,', 'pieceId: isResend ? null : drop.content_id,', [ring]],
    ['the title not looked at when a piece is added', C, '      input.display_title = wordsToKeep(input.display_title);\n', '', [words]],
    ['the text not looked at when a piece is changed', C, 'data.display_caption = text(input.display_caption)', 'data.display_caption = input.display_caption', [words]],
    ['messages back in Deliverables', K, "        asset_type: { not: 'auto_message' },\n", '', lists],
    ['the coach is told a check-in is a message', D, "drop.asset_id === CHECK_IN ? 'a check-in' : 'a message'", "drop.asset_id === '' ? 'a check-in' : 'a message'", [ring]],
  ]);
  expect(all.red).toEqual([]);
  expect(missed).toEqual([]);
});
