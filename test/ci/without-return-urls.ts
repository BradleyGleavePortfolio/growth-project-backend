/**
 * CONNECT-RETURN-URLS-BE added four lines to .github/fly-env-desired-state.json: the two Stripe
 * Connect address names under "secrets" (both "unset") and their two gates. all-on-be, photos-on-be
 * and switch-on-be pin the whole manifest as it was before that, so they read it without these four
 * lines and their pins still cover every other line. fly-env-manifest.spec.ts and
 * fly-env-sync-behavior.spec.ts pin the four lines and what Fly Env Sync does with them.
 */

import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');

/** The two names, in manifest order. */
export const RETURN_URL_NAMES = ['STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const LINE = new RegExp(`^ {4}"(?:${RETURN_URL_NAMES.join('|')})": "`);

/** The manifest text without the lines of the two names, every other line as it is. */
export const withoutReturnUrls = (manifestText: string): string =>
  manifestText
    .split('\n')
    .filter((l) => !LINE.test(l))
    .join('\n');

/** What the real validator CLI prints for a manifest text (it throws when the text is refused). */
export function validateCli(manifestText: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fly-env-manifest-'));
  try {
    const file = join(dir, 'desired-state.json');
    writeFileSync(file, manifestText);
    return execFileSync(
      process.execPath,
      ['scripts/fly-env/fly-env-manifest.js', 'validate', file, 'src/common/env-validation.ts'],
      { cwd: ROOT, encoding: 'utf8' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
