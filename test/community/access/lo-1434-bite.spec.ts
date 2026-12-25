// LO lens, growth-project-backend#1434 round 1: the cut bite files still bite. Throwaway, never merged.
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  formTurnsRed,
  MUTATIONS,
  mutationTurnsRed,
  named,
  SOURCE_FORMS,
} from './ls-1185-bite-contract';
import { createProbeCopy } from './ls-1185-probe-copy';

describe('LO 1434: a control that is broken on purpose is red', () => {
  it('a reader that reads nothing is not called a bite', () => {
    expect(() => formTurnsRed('direct', 'export const read = 1;')).toThrow(/toBeGreaterThan/);
  }, 120000);

  it('a guard that was not taken away is not called a bite', () => {
    const [[name, file, before]] = named(MUTATIONS, 'outgoing block removed');
    expect(() => mutationTurnsRed(name, file, before, before)).toThrow(/toBeGreaterThan/);
  }, 120000);

  it('a line that is no longer in the file is refused, and so is an unknown name', () => {
    const [[name, file]] = named(MUTATIONS, 'incoming block removed');
    expect(() => mutationTurnsRed(name, file, 'no such line', '')).toThrow(/toBe/);
    expect(() => named(SOURCE_FORMS, 'no such form')).toThrow(/no bite control has the name/);
  }, 120000);

  it('with a contract that sees nothing, every one of the three files is red and the list case is not', () => {
    const root = createProbeCopy();
    const report = join(mkdtempSync(join(tmpdir(), 'lo1434-b-')), 'r.json');
    try {
      writeFileSync(
        join(root, 'test/community/access/member-content-access.spec.ts'),
        "it('sees nothing', () => undefined);\n",
      );
      const run = spawnSync(
        process.execPath,
        [
          require.resolve('jest/bin/jest'),
          '--runInBand',
          '--json',
          `--outputFile=${report}`,
          'test/community/access/ls-1185-bite-',
        ],
        { cwd: root, encoding: 'utf8', timeout: 280000, maxBuffer: 8 * 1024 * 1024 },
      );
      if (run.error) throw run.error;
      const r = JSON.parse(readFileSync(report, 'utf8'));
      const all = r.testResults.flatMap((x: any) =>
        x.assertionResults.map((a: any) => `${x.name.split('/').pop()} ${a.status} ${a.title}`),
      );
      process.stdout.write(`LO-BITE\n${all.join('\n')}\n`);
      expect(all.filter((x: string) => x.includes(' failed '))).toHaveLength(11);
      expect(all.filter((x: string) => x.includes(' passed '))).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300000);
});
