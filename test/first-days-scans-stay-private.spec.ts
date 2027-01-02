/**
 * THIRTY-DAYS: the body scan numbers a client typed in are read in one place. Whoever wants them elsewhere (a prompt of
 * Roman, a push, a log, an admin page) meets this list first. Row rules and rights: test/rls/first-days-rls.spec.ts.
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '../src');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
    f.isDirectory() ? files(join(dir, f.name)) : f.name.endsWith('.ts') ? [join(dir, f.name)] : [],
  );

it("only the page of the first 30 days, the client's own data copy and account deletion name them", () => {
  const naming = files(SRC)
    .filter((f) => /firstDaysScan\b|first_days_scans/i.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f))
    .sort();
  expect(naming).toEqual([
    'account-deletion/account-deletion.manifest.ts',
    'coach/first-days.service.ts',
    'data-export/data-export.service.ts',
  ]);
});
