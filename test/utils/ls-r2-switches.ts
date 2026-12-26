import { readFileSync } from 'fs';
import { join } from 'path';
/** Every FEATURE_* switch on, the way the job "All switches on" of optional-checks.yml sets them. */
const d = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '.github', 'fly-env-desired-state.json'), 'utf8'),
);
const names = ['flags', 'gates', 'excluded'].flatMap((s) => Object.keys(d[s] ?? {}));
export const on = [...new Set(names)].filter(
  (n) => /^FEATURE_[A-Z0-9_]+$/.test(n) && !/_(ALLOWLIST|IDS)$/.test(n),
);
for (const n of on) process.env[n] = 'true';
process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'ab'.repeat(32);
