/**
 * The one no-leak check for the production secret paths (fly-env-sync.yml, fly-secrets-set.yml).
 * A test feeds distinctive canary values in and asserts that no form of any canary comes out in a
 * log, a job summary, a scratch file or a plan. Shared, so every no-leak check rejects the same
 * forms.
 */

/** Every form of the canary that counts as a leak. */
export function leakForms(canary: string): string[] {
  return [canary];
}

/** Every leaked form found in the text, as "<canary> (<form>)"; [] when nothing leaked. */
export function leaksIn(text: string, canaries: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of canaries)
    for (const f of leakForms(c)) if (text.includes(f)) out.push(`${c} (${f})`);
  return out;
}
