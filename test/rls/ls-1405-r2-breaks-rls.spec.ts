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
  ['0 nothing broken, and the seat\'s own attacks', W, 'x', 'x', ['test/rls/ls-1405-r2-rls.spec.ts']],
  ['1 only the rows the list shows are asked for their kind', T, "scheduled_drops: { distinct", "scheduled_drops: { where: { status: { in: ['pending', 'due', 'dispatching', 'fired', 'delivered'] } }, distinct", [...page, ...live]],
  ['2 the refusal names a word nobody can fill in', W, 'Write {first name} for', 'Write {client} for', words],
  ['3 the spelling the refusal names is not filled in any more', W, "new Set(['firstname', ", 'new Set([', words],
  ['4 a name cut one sign too early', N, 'slice(0, 60)', 'slice(0, 59)', [...hello, ...words]],
  ['5 the page of messages alone loses its last line', H, '<p class="alt">Open the Growth Project app to start your deliverables.</p>', "${vm.messagesOnly ? '' : '<p class=\"alt\">Open the Growth Project app to start your deliverables.</p>'}", [...page, ...live]],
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
      const done = spawnSync('npx', ['jest', '--config', db ? rls : plain, ...files, '--runInBand', '--testTimeout=60000', '--json', '--outputFile=/tmp/zz.json'], {
        env: { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_break?connection_limit=1` },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      if (n === 0) lines.push(...`${done.stdout}`.split('\n').filter((l) => /^(PAGE|TYPED) /.test(l)));
      const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
      ran += out.numTotalTests;
      for (const f of out.testResults) {
        if (f.assertionResults.length === 0) red.push(`${f.name.split('/').pop()} DID NOT RUN: ${String(f.message).slice(0, 300)}`);
        for (const a of f.assertionResults) {
          if (a.status === 'passed') continue;
          const why = String(a.failureMessages?.[0] ?? '').replace(/\u001b\[[0-9;]*m/g, '');
          red.push(`${a.fullName} >> ${why.replace(/\s+/g, ' ').slice(0, 1500)}`);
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
