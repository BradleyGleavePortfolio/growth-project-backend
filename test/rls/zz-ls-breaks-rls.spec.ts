import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const R = 'src/packages/asset-resolvers/auto-message.resolver.ts';
const W = 'src/packages/message-words.ts';
const C = 'src/packages/package-contents.service.ts';
const D = 'src/packages/drip-dispatcher.cron.ts';
const P = 'src/packages/package-push.service.ts';
const F = 'src/packages/purchase-fanout.service.ts';
const words = ['test/package-message-words.spec.ts'];
const ring = ['test/package-one-ring.spec.ts'];
const live = ['test/rls/package-words-rls.spec.ts'];
type Break = [string, string, string, string, string[]];
const breaks: Break[] = [
  ['0 nothing broken', R, 'x', 'x', [...words, ...ring, 'test/ls-1405-r1.spec.ts']],
  ['1 the name of the coach in place of the client', R, 'where: { id: input.clientId },', 'where: { id: input.coachId },', [...ring, ...live]],
  ['2 the name read beside the purchase, not in it', R, '(input.tx ?? this.prisma).user', 'this.prisma.user', live],
  ['3 the piece not handed over at the purchase', F, 'pieceId: drop.content_id,', '', [...ring, ...live]],
  ['4 the piece not handed over at the tick', D, 'pieceId: drop.content_id,', '', [...ring, ...live]],
  ['5 the piece not handed over by a push', P, 'pieceId: drop.content_id,', '', ring],
  ['6 the key is the piece, not the row', R, 'client_message_id: input.scheduledDropId ?? undefined', 'client_message_id: input.pieceId ?? undefined', [...ring, ...live]],
  ['7 the text not looked at, attach', C, 'input.display_caption = wordsToKeep(input.display_caption);', '', words],
  ['8 the text not looked at, patch', C, 'data.display_caption = text(input.display_caption)', 'data.display_caption = input.display_caption', words],
  ['9 an unknown word is kept, not refused', W, 'throw new BadRequestException({', 'return _typed; new BadRequestException({', words],
  ['10 no name says friend', W, "'$1$2there'", "'$1$2friend'", words],
  ['11 a sentence without the name loses its capital', W, 'next.toUpperCase()', 'next', words],
  ['12 square brackets not read', W, "|\\[([^[\\]{}]*)\\]/g", '/g', words],
  ['13 the look behind left out', W, '(?<!\\{)\\{+', '\\{+', words],
  ['14 the marker of the first send left out', R, 'const useMarker = !!(purchaseId && contentId);', 'const useMarker = false as boolean;', [...ring, ...live, 'test/purchase-fanout-real-body.spec.ts', 'test/rls/join-delivery-rls.spec.ts']],
  ['15 the messages of the list of a purchase named by title', 'src/checkout/checkout.service.ts', "asset_type: { not: 'auto_message' },", "NOT: { asset_type: 'auto_message', display_title: null },", ['test/checkout-buyer-drops.spec.ts', 'test/thank-you.ssr.spec.ts', ...live]],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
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
    for (const one of specs.filter((s) => s.startsWith('test/rls/') === db)) {
      if (db) {
        sql('DROP DATABASE IF EXISTS zz_break WITH (FORCE)');
        sql('CREATE DATABASE zz_break TEMPLATE rls_replay');
      }
      spawnSync('npx', ['jest', '--config', db ? 'jest.rls.config.js' : 'jest.config.js', one, '--runInBand', '--testTimeout=60000', '--json', '--outputFile=/tmp/zz.json'], {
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
  lines.push(`BREAK ${name} | ran ${ran} | red ${red.length}${red.slice(0, 6).map((r) => `\nBREAKRED   ${r}`).join('')}`);
});

it('every break is run', () => {
  process.stdout.write(`\n${lines.join('\n')}\n`);
  expect(lines.filter((l) => l.includes('NOT DONE'))).toEqual([]);
});
