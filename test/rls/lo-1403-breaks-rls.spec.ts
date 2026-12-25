
/** LO lens: each line of the change broken once, the PR's own live suite run against it. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(1_500_000);
const CARD = 'src/coach/consultation/coach-card';
const INV = 'src/invite-codes/invite-codes.service.ts';
const FULL = 'existing.max_uses !== null && existing.used_count >= existing.max_uses';
const cases: Array<[string, string, string, string]> = [
  ['M1 no CoachGuard on the card', `${CARD}.controller.ts`, '@UseGuards(JwtAuthGuard, CoachGuard)', '@UseGuards(JwtAuthGuard)'],
  ['M2 the text is not trimmed', `${CARD}.service.ts`, 'words?.trim() || null', 'words || null'],
  ['M3 an empty text stays empty', `${CARD}.service.ts`, 'words?.trim() || null', 'words?.trim() ?? null'],
  ['M4 the draft keeps its old bio', `${CARD}.service.ts`, `'{answers,bio}'`, `'{answers,bio_was}'`],
  ['M5 every coach\'s draft is written', `${CARD}.service.ts`, 'WHERE "coach_id" = ${coachId}`', 'WHERE "coach_id" <> ${coachId} OR true`'],
  ['M6 281 characters are taken', `${CARD}.dto.ts`, '@MaxLength(BIO_MAX)', '@MaxLength(BIO_MAX + 1)'],
  ['M7 a body without bio clears it', `${CARD}.dto.ts`, 'card.bio !== null', 'card.bio != null'],
  ['M8 no row: silence', `${CARD}.service.ts`, '.count === 0) throw', '.count < 0) throw'],
  ['M9 0.001 is refused', 'src/log/log.dto.ts', 'MULTIPLIER = 0.001;', 'MULTIPLIER = 0.002;'],
  ['M10 0.0009 is taken', 'src/log/log.dto.ts', 'MULTIPLIER = 0.001;', 'MULTIPLIER = 0.0005;'],
  ['M11 a used one is revoked', INV, 'if (full && !existing.revoked)', 'if (false && full && !existing.revoked)'],
  ['M12 full means more than full', INV, FULL, FULL.replace('>=', '>')],
  ['M13 any join refuses, shared codes too', INV, `const full = ${FULL}`, 'const full = existing.accepted_by_user_id !== null'],
  ['M14 a second revoke is refused', INV, 'if (full && !existing.revoked)', 'if (full)'],
  ['M15 a code without a limit counts as one place', INV, `const full = ${FULL}`, 'const full = existing.used_count >= (existing.max_uses ?? 1)'],
  ['M16 the refusal is a 400', INV, "if (full && !existing.revoked) {\n      throw new ConflictException({", "if (full && !existing.revoked) {\n      throw new BadRequestException({"],
];
describe('LO breaks 1403', () => {
  const said: string[] = [];
  afterAll(() => void process.stderr.write(`\n${said.join('\n')}\n`));
  it.each(cases)('%s', (name, file, from, to) => {
    const was = readFileSync(file, 'utf8');
    expect(was.split(from).length).toBe(2);
    writeFileSync(file, was.replace(from, () => to));
    try {
      const out = '/tmp/lo-break.json';
      spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', 'test/rls/saves-true-rls.spec.ts', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { stdio: 'ignore', env: process.env });
      const r = JSON.parse(readFileSync(out, 'utf8'));
      const red = r.testResults[0].assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title);
      said.push(`LO> ${name}: ${red.length} red of ${r.numTotalTests}: ${red.slice(0, 4).join(' | ')}`);
      expect(r.numTotalTests).toBe(38);
      expect(red.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, was);
    }
  });
});
