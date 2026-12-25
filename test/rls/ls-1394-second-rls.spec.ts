// @ts-nocheck
/** LS seat, round 1 of #1394: the race at the head and with one more check, then the covering suites on head and main. */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const PHOTOS = 'src/messaging/chat-photos.ts';
const FROM = '          return row;\n        },\n        { timeout: 15_000 },';
const TO = `          const target = { in: photos.map(({ key }) => sentImageKey(key)) };
          const where = { kind: 'image_object', target };
          if (await tx.communityVoiceErasure.count({ where })) throw refused('key_used');
${FROM}`;
const run = (args, env = {}, timeout = 600_000) => {
  const done = spawnSync('npx', args, { encoding: 'utf8', env: { ...process.env, ...env }, timeout, maxBuffer: 1 << 28 });
  return { status: done.status, out: `${done.stdout}${done.stderr}` };
};
const lines = (out, re) => [...new Set(out.split('\n').filter((l) => re.test(l)).map((l) => l.trim().slice(0, 400)))].join('\n');
const live = (...specs) => run(['jest', '--config', 'jest.rls.config.js', ...specs, '--runInBand', '--testTimeout=60000']);
const RACE = ['test/rls/chat-photos-race-rls.spec.ts', 'test/rls/ls-1394-race-rls.spec.ts'];

(DB_URL ? describe : describe.skip)('LS #1394 second run', () => {
  it('the race at the head', () => {
    const { out } = live(...RACE);
    console.log(`HEAD\n${lines(out, /^Tests:|^(PASS|FAIL)|R2 |✓|✕|error TS|^\s+[-+] /)}`);
    expect(out).toMatch(/Tests:.*total/);
  }, 400_000);

  it('the race with the ledger asked once more after the copies', () => {
    const was = readFileSync(PHOTOS, 'utf8');
    expect(was.split(FROM).length).toBe(2);
    writeFileSync(PHOTOS, was.replace(FROM, () => TO));
    let race;
    let own;
    try {
      race = live(...RACE);
      own = live('test/rls/chat-photos-rls.spec.ts');
    } finally {
      writeFileSync(PHOTOS, was);
    }
    console.log(`WITH THE CHECK\n${lines(race.out, /^Tests:|^(PASS|FAIL)|R2 |✓|✕|error TS|^\s+[-+] /)}\nTHE SUITE OF THE CHANGE\n${lines(own.out, /^Tests:|✕|error TS/)}`);
    expect([race.status, own.status]).toEqual([0, 0]);
  }, 600_000);

  it('the covering suites on the head with main merged in', () => {
    const files = readFileSync('test/rls/ls-1394-cover.txt', 'utf8').split('\n').filter(Boolean);
    expect(files.filter((f) => !existsSync(f))).toEqual([]);
    const { status, out } = run(['jest', '--ci', '--runInBand', ...files], { TEST_DATABASE_URL: '' }, 900_000);
    console.log(`COVER ${files.length} files\n${lines(out, /^Tests:|^Test Suites:|^FAIL|^\s+●.*›/)}`);
    expect(status).toBe(0);
  }, 900_000);

  it('the type check on the head with main merged in', () => {
    const { status, out } = run(['tsc', '--noEmit'], { NODE_OPTIONS: '--max-old-space-size=6144' }, 600_000);
    console.log(`TSC ${status} ${lines(out, /error TS/)}`);
    expect(status).toBe(0);
  }, 600_000);
});
