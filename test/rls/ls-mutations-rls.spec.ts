/** LS seat: breaks the change in one place at a time and runs the suites that hold it. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const LIVE = 'test/rls/chat-photo-erase-rls.spec.ts';
const PAGE = 'test/privacy-words-be.spec.ts';
const MANIFEST = 'src/account-deletion/account-deletion.manifest.ts';
const SERVICE = 'src/account-deletion/account-deletion.service.ts';
const EXPORT = 'src/data-export/data-export.service.ts';
const PAGES = 'src/public-pages/trust-pages.html.ts';
const run = (spec: string) => {
  const out = `/tmp/ls-mut-${process.pid}.json`;
  const config = spec === LIVE ? 'jest.rls.config.js' : 'jest.config.js';
  const args = ['jest', '--config', config, spec, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`];
  spawnSync('npx', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  const got = JSON.parse(readFileSync(out, 'utf8'));
  const tests: Array<{ status: string; title: string }> = got.testResults.flatMap((r: any) => r.assertionResults);
  return {
    total: got.numTotalTests as number,
    passed: got.numPassedTests as number,
    failed: tests.filter((t) => t.status === 'failed').map((t) => t.title.slice(0, 70)),
  };
};
const say = (what: string, value: unknown) =>
  process.stdout.write(`\nLSM ${what}: ${JSON.stringify(value)}\n`);
const READ = "sender_id: { not: userId },\n            card: { card_type: PHOTO_CARD_TYPE },";
const CASES: Array<[string, string, string, string, string]> = [
  ['manifest: the cards of the thread instead of the sender', MANIFEST, "model: 'CoachMessageCard',\n    field: 'message.sender_id'", "model: 'CoachMessageCard',\n    field: 'message.client_id'", LIVE],
  ['manifest: another kind of card', MANIFEST, 'where: { card_type: PHOTO_CARD_TYPE }', "where: { card_type: 'share' }", LIVE],
  ['deletion: own photos recorded one by one as well', SERVICE, READ, READ.replace('userId', 'null'), LIVE],
  ['deletion: the coach side of the thread is read', SERVICE, `client_id: userId,\n            ${READ}`, `coach_id: userId,\n            ${READ}`, LIVE],
  ['deletion: only the sent copy is recorded', SERVICE, 'chatPhotoErasures(m.card, m.sender_id))', "chatPhotoErasures(m.card, m.sender_id).filter((t) => t.target.endsWith('.sent.jpg')))", LIVE],
  ['deletion: another reason', SERVICE, "'account_deletion',\n          now,", "'author_delete',\n          now,", LIVE],
  ['deletion: the read stands outside the transaction', SERVICE, 'await tx.coachMessage.findMany({\n          where: {\n            client_id', 'await this.prisma.coachMessage.findMany({\n          where: {\n            client_id', LIVE],
  ['download: the size is missing', EXPORT, 'return { width, height, size_bytes };', 'return { width, height };', LIVE],
  ['download: a sign of a photo on what others sent', EXPORT, "redacted: true,\n          note: 'This message was sent by another", "redacted: true,\n          ...(card ? { card: true } : {}),\n          note: 'This message was sent by another", LIVE],
  ['download: only the first photo', EXPORT, '{ ...msg, photos } : msg', '{ ...msg, photos: photos.slice(0, 1) } : msg', LIVE],
  ['page: the date stays a day early', PAGES, "POLICY_LAST_REVIEWED = '2026-12-26'", "POLICY_LAST_REVIEWED = '2026-12-25'", PAGE],
  ['page: AI sentence turned round', PAGES, 'can see them. No AI looks at them.', 'can see them.', PAGE],
];
describe('mutations', () => {
  it('as it stands both suites are green', () => {
    const got = [run(LIVE), run(PAGE)];
    say('control', got.map((g) => [g.passed, g.total, g.failed]));
    expect(got.flatMap((g) => g.failed)).toEqual([]);
  }, 300_000);
  it.each(CASES)('%s', (name, file, from, to, spec) => {
    const was = readFileSync(file, 'utf8');
    expect(was.split(from)).toHaveLength(2);
    writeFileSync(file, was.replace(from, () => to));
    try {
      const got = run(spec);
      say(name, [got.failed.length, got.total, got.failed]);
      expect(got.total).toBeGreaterThan(5);
      expect(got.failed.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, was);
    }
  }, 300_000);
});
