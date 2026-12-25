// LS lens, round 1: the subjects of the digests are read as they are sent.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

jest.setTimeout(5 * 60_000);
it.each([
  ['the weekly subject of a coach', 'Your weekly coach summary — '],
  ['the weekly subject with clients who need the coach', 'need check-in this week — your weekly summary'],
])('%s with the old name turns the name test red', (_name, words) => {
  const root = path.join(__dirname, '..');
  const file = path.join(root, 'src/notifications/digest.service.ts');
  const before = fs.readFileSync(file, 'utf8');
  expect(before).toContain(words);
  fs.writeFileSync(file, before.replace(words, () => `${words} Growth Project `));
  try {
    const run = spawnSync('npx', ['jest', '--ci', '--silent', 'test/app-name-in-emails.spec.ts'], { cwd: root });
    expect(run.status).toBe(1);
  } finally {
    fs.writeFileSync(file, before);
  }
});
