import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const R = 'src/packages/asset-resolvers/auto-message.resolver.ts';
const W = 'src/packages/message-words.ts';
const C = 'src/packages/package-contents.service.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const P = 'src/packages/package-push.service.ts';
const F = 'src/packages/purchase-fanout.service.ts';
const O = 'src/onboarding/onboarding.service.ts';
const U = 'src/messaging/unanswered.ts';
const words = ['test/package-message-words.spec.ts'];
const ring = ['test/package-one-ring.spec.ts'];
const live = ['test/rls/package-words-rls.spec.ts'];
const wait = ['test/rls/unanswered-rls.spec.ts'];
const READ = `wordsToSend(kept, () =>
      (input.tx ?? this.prisma).user.findUnique({
        where: { id: input.clientId },
        select: { name: true, email: true },
      }),
    );`;
const kept = (key: string) => `wordsToSend(kept, () => {
      const seen = ((this as unknown as { seen?: Record<string, unknown> }).seen ??= {});
      return (seen[${key}] ??= (input.tx ?? this.prisma).user.findUnique({
        where: { id: input.clientId },
        select: { name: true, email: true },
      })) as never;
    });`;
const KEY = 'client_message_id: input.scheduledDropId ?? undefined';
type Break = [string, string, string, string, string[]];
const breaks: Break[] = [
  ['0 nothing broken', R, 'x', 'x', [...words, ...ring, 'test/checkout-buyer-drops.spec.ts', 'test/thank-you.ssr.spec.ts', 'test/onboarding.service.spec.ts', 'test/coach-brief.service.spec.ts', 'test/r5-maintenance-hold.spec.ts', 'test/purchase-fanout-real-body.spec.ts', ...live, ...wait]],
  ['1 one name for all clients of a push', R, READ, kept("'one'"), [...ring, ...live]],
  ['2 the name read once for two rows of a tick', R, READ, kept('input.clientId'), ring],
  ['3 no key for the chat', R, KEY, 'client_message_id: undefined', [...ring, ...live]],
  ['4 the key left out above push_seq 0', R, KEY, 'client_message_id: input.contentId ? (input.scheduledDropId ?? undefined) : undefined', [...ring, ...live]],
  ['5 the name put in as a string', W, 'text.replaceAll(KEPT, () => name)', 'text.replaceAll(KEPT, name)', words],
  ['6 the second ring back at the purchase', F, "if (drop.asset_type === 'auto_message') continue;", '', [...ring, 'test/purchase-fanout-real-body.spec.ts']],
  ['7 the second ring back at the tick', D, "if (drop.asset_type !== 'auto_message') {", 'if (drop.asset_type) {', [...ring, ...live]],
  ['8 the second ring back at a push', P, "if (opts.notify && content.asset_type !== 'auto_message') {", 'if (opts.notify) {', ring],
  ['9 the card left out', R, 'input.assetId === CHECK_IN', 'input.assetId === null', [...ring, ...live]],
  ['10 the card names the piece from contentId', R, 'input.pieceId ?? null', 'input.contentId ?? null', ring],
  ['11 the card on every message', R, 'input.assetId === CHECK_IN', 'input.assetId !== null', ring],
  ['12 the title not looked at, attach', C, 'input.display_title = wordsToKeep(input.display_title);', '', words],
  ['13 the title not looked at, patch', C, 'data.display_title = text(input.display_title)', 'data.display_title = input.display_title', words],
  ['14 the words of every type looked at', C, "row.asset_type === 'auto_message' ? wordsToKeep(typed) : typed", 'wordsToKeep(typed)', words],
  ['15 the word not in the answer', 'src/filters/error-details.ts', 'MESSAGE_WORD_UNKNOWN: {', 'MESSAGE_WORD_OTHER: {', words],
  ['16 an email address taken for a name', W, 'firstNameOf(realNameOrEmpty(client?.name, client?.email))', 'firstNameOf(client?.name)', words],
  ['17 a failed read of the name taken for no name', R, `select: { name: true, email: true },
      }),`, `select: { name: true, email: true },
      }).catch(() => null),`, live],
  ['18 texts back on the list of the purchase', 'src/checkout/checkout.service.ts', "asset_type: { not: 'auto_message' },", '', ['test/checkout-buyer-drops.spec.ts', 'test/thank-you.ssr.spec.ts', ...live]],
  ['19 the coach is told the type', D, "(drop.asset_type === 'auto_message' ? message : drop.asset_type)", 'drop.asset_type', ring],
  ['20 the coach is told a message for a check-in', D, "drop.asset_id === CHECK_IN ? 'a check-in' : 'a message'", "'a message'", ring],
  ['21 the brief says unread', 'src/coach/brief/coach-brief.service.ts', '`Clients waiting for a reply: ', '`Unread messages: ', ['test/coach-brief.service.spec.ts', ...wait]],
  ['22 an archived client on the list', U, 'AND u."archived_at" IS NULL ', '', wait],
  ['23 a delivery looked up by the client', U, 'd."message_id" = m."id"', 'd."recipient_id" = m."client_id"', wait],
  ['24 no word of the floor', O, 'if (m.floor_applied)', 'if (m.floor_applied === null)', ['test/onboarding.service.spec.ts']],
  ['25 no word of the hold', O, 'if (m.maintenance_hold)', 'if (m.maintenance_hold === null)', ['test/onboarding.service.spec.ts']],
  ['26 the formula by its name', 'src/macros/macros.service.ts', 'Energy at rest ', 'Mifflin-St Jeor BMR ', ['test/r5-maintenance-hold.spec.ts']],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
const fast = (base: string) => {
  writeFileSync(
    `zz.${base}`,
    `const c = require('./${base}'); module.exports = { ...c, transform: { '^.+\\\\.tsx?$': ['ts-jest', { ...((c.transform || {})['^.+\\\\.ts$'] || [])[1], isolatedModules: true, diagnostics: false }] } };`,
  );
  return `zz.${base}`;
};
const plain = fast('jest.config.js');
const rls = fast('jest.rls.config.js');

const lines: string[] = [];
breaks.forEach(([name, file, from, to, specs], n) => {
  const before = readFileSync(file, 'utf8');
  if (n > 0) {
    if (before.split(from).length !== 2) {
      lines.push(`BREAK ${name} | NOT DONE: found ${before.split(from).length - 1} times`);
      return;
    }
    writeFileSync(file, before.replace(from, () => to));
  }
  const red: string[] = [];
  let ran = 0;
  for (const db of [false, true]) {
    const list = specs.filter((s) => s.startsWith('test/rls/') === db);
    for (const one of db ? list : [list]) {
      if (one.length === 0) continue;
      if (db) {
        sql('DROP DATABASE IF EXISTS zz_break WITH (FORCE)');
        sql('CREATE DATABASE zz_break TEMPLATE rls_replay');
      }
      const files = Array.isArray(one) ? one : [one];
      spawnSync('npx', ['jest', '--config', db ? rls : plain, ...files, '--runInBand', '--testTimeout=60000', '--json', '--outputFile=/tmp/zz.json'], {
        env: { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_break?connection_limit=1` },
      });
      const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
      ran += out.numTotalTests;
      for (const f of out.testResults) {
        if (f.assertionResults.length === 0) red.push(`${f.name.split('/').pop()} DID NOT RUN: ${String(f.message).slice(0, 300)}`);
        for (const a of f.assertionResults) if (a.status !== 'passed') red.push(a.fullName);
      }
    }
  }
  writeFileSync(file, before);
  lines.push(`BREAK ${name} | ran ${ran} | red ${red.length}${red.map((r) => `\nBREAKRED   ${r}`).join('')}`);
});

it('every break is run', () => {
  process.stdout.write(`\n${lines.join('\n')}\n`);
  expect(lines.filter((l) => l.includes('NOT DONE'))).toEqual([]);
});
