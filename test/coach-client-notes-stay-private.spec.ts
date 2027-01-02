/**
 * CALL-PAGE: a coach's private notes are read in one place. Whoever wants them elsewhere (a prompt of Roman, a push, a
 * log, an export, an admin page) meets this list first. Row rules and rights: test/rls/call-page-rls.spec.ts.
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '../src');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
    f.isDirectory() ? files(join(dir, f.name)) : f.name.endsWith('.ts') ? [join(dir, f.name)] : [],
  );

it("only the page before the call and the coach's own download read them, and account deletion removes them", () => {
  const naming = files(SRC)
    .filter((f) => /CoachClientNote|coach_notes_(written|about)/i.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f))
    .sort();
  expect(naming).toEqual([
    'account-deletion/account-deletion.manifest.ts',
    'coach/call-page.service.ts',
    'data-export/data-export.service.ts',
  ]);
});
