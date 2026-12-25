import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const W = 'src/packages/message-words.ts';
const N = 'src/engagement/welcome-template.ts';
const T = 'src/storefront/thank-you.service.ts';
const H = 'src/storefront/thank-you.html.ts';
const words = ['test/package-message-words.spec.ts', 'test/package-words-refusal.spec.ts'];
const page = ['test/thank-you.ssr.spec.ts', 'test/ls-1201-storefront-charge-date.spec.ts'];
const hello = ['test/engagement/welcome-settings.spec.ts'];
const live = ['test/rls/package-words-rls.spec.ts'];
type Break = [string, string, string, string, string[]];
const breaks: Break[] = [
  ['0 nothing broken', W, 'x', 'x', [...words, ...page, ...hello, ...live]],
  ['1 the button in the sentence again', W, 'Write {first name} for the client\'s name,', 'Tap Add first name,', words],
  ['2 the block also after messages alone', H, ' && !vm.messagesOnly', '', [...page, ...live]],
  ['3 one message among other pieces is enough', T, 'kinds.every(', 'kinds.some(', [...page, ...live]],
  ['4 no piece at all counts as messages alone', T, 'kinds.length > 0 && ', '', [...page, ...live]],
  ['5 the name cut by half characters', N, "Array.from(first).slice(0, 60).join('')", 'first.slice(0, 60)', [...hello, ...words, ...live]],
  ['6 the name not cut at all', N, "Array.from(first).slice(0, 60).join('')", 'first', [...hello, ...words]],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
const plain = 'jest.config.js';
const rls = 'jest.rls.config.js';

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
        for (const a of f.assertionResults) {
          if (a.status === 'passed') continue;
          const why = String(a.failureMessages?.[0] ?? '').replace(/\u001b\[[0-9;]*m/g, '');
          red.push(`${a.fullName} >> ${why.replace(/\s+/g, ' ').slice(0, 330)}`);
        }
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
