/**
 * The one no-leak check for the production secret paths (fly-env-sync.yml, fly-secrets-set.yml).
 * A test feeds distinctive canary values in and asserts that no form of any canary comes out in a
 * log, a job summary, a scratch file or a plan. Shared, so every no-leak check rejects the same
 * forms.
 */

/**
 * The base64 text that a canary always produces when it starts `skip` bytes into a 3-byte group,
 * whatever bytes come before or after it: the groups made of canary bytes only.
 */
function base64Core(canary: Buffer, skip: number, url: boolean): string {
  const padded = Buffer.concat([Buffer.alloc(skip), canary]);
  const full = Math.floor(padded.length / 3);
  const first = skip === 0 ? 0 : 1;
  if (full - first < 1) return '';
  const core = padded.subarray(first * 3, full * 3).toString(url ? 'base64url' : 'base64');
  return core;
}

/**
 * Every form of the canary that counts as a leak: as is, hex (lower and upper case) and base64
 * (standard and URL-safe) at each of the three byte alignments, so the canary is caught inside a
 * longer encoded value too (b#1311 LO C2).
 */
export function leakForms(canary: string): string[] {
  const b = Buffer.from(canary, 'utf8');
  const hex = b.toString('hex');
  const forms = new Set<string>([canary, hex, hex.toUpperCase()]);
  for (const skip of [0, 1, 2])
    for (const url of [false, true]) {
      const core = base64Core(b, skip, url);
      if (core.length >= 4) forms.add(core);
    }
  return [...forms];
}

/**
 * Fix round 1 (LO C2, LS C2): `parts` are the secret parts of fake values chosen so that no window
 * of `window` characters (6 unless set) can occur in normal output by chance; any such window in
 * the text is a printed part of a value.
 */
export interface LeakOptions {
  parts?: readonly string[];
  window?: number;
}

/** Every run of `n` characters in a row of the value (the value itself when it is shorter). */
export function windowsOf(value: string, n: number): string[] {
  if (value.length <= n) return [value];
  const out = new Set<string>();
  for (let i = 0; i + n <= value.length; i++) out.add(value.slice(i, i + n));
  return [...out];
}

/**
 * Every leak found in the text, as "<canary> (<form>)" or "<part> (part <window>)"; [] when
 * nothing leaked. Each form is looked for in the text as it is and with all whitespace removed,
 * so a value printed in pieces across lines (`fold -w 12`, a wrapped log line) is still found.
 */
export function leaksIn(
  text: string,
  canaries: readonly string[],
  options: LeakOptions = {},
): string[] {
  const flat = text.replace(/\s+/g, '');
  const found = (f: string): boolean => text.includes(f) || flat.includes(f);
  const out: string[] = [];
  for (const c of canaries) for (const f of leakForms(c)) if (found(f)) out.push(`${c} (${f})`);
  for (const p of options.parts ?? [])
    for (const w of windowsOf(p, options.window ?? 6)) if (found(w)) out.push(`${p} (part ${w})`);
  return out;
}
