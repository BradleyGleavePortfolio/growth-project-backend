/**
 * Who writes each name on the production Fly app (STRIPE-CONNECT-SECRET-PATH-BE P3 and P4,
 * STRIPE-PUBLISHABLE-PATH-BE Q3). One writer per Fly name: an operator workflow that calls
 * `flyctl secrets set` or `flyctl secrets import`, or Fly Env Sync for the names the manifest
 * manages. Shared by the one-writer checks so they all read the same list.
 */

import { readdirSync, readFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { join } from 'path';

import type { FlyEnvManifest } from '../../scripts/fly-env/fly-env-manifest';

export const ENV_SYNC = 'fly-env-sync.yml';
/** The writer name for every name the manifest manages (Fly Env Sync sets or unsets it). */
export const MANIFEST_WRITER = 'fly-env-sync.yml (manifest)';

interface Step {
  run?: string;
}

/** Every workflow file's text, by file name. */
export function workflowTexts(root: string): Record<string, string> {
  const dir = join(root, '.github', 'workflows');
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir)
    .filter((x) => /\.ya?ml$/.test(x))
    .sort())
    out[f] = readFileSync(join(dir, f), 'utf8');
  return out;
}

/**
 * The Fly names each workflow writes, by file, from the workflows' own text. Fly Env Sync is left
 * out: it writes the manifest's names (manifestWrites).
 */
export function namesWrittenByWorkflows(texts: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const text = texts['fly-secrets-set.yml'];
  if (text === undefined) return out;
  const wf = parseYaml(text) as { jobs: Record<string, { steps?: Step[] }> };
  const names = new Set<string>();
  for (const job of Object.values(wf.jobs))
    for (const s of job.steps ?? []) {
      const run = s.run ?? '';
      const at = run.indexOf('flyctl secrets set');
      if (at < 0) continue;
      for (const m of run.slice(at).matchAll(/(?:^|\s)([A-Z][A-Z0-9_]*)=/g)) names.add(m[1]);
    }
  out['fly-secrets-set.yml'] = [...names].sort();
  return out;
}

/** Names Fly Env Sync writes: every flag, and every secret declared "github-secret" or "unset". */
export function manifestWrites(m: FlyEnvManifest): string[] {
  return [
    ...Object.keys(m.flags),
    ...Object.entries(m.secrets)
      .filter(([, v]) => v !== 'present')
      .map(([n]) => n),
  ].sort();
}

/** Every Fly name with each of its writers. */
export function flyWriters(
  texts: Record<string, string>,
  m: FlyEnvManifest,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (name: string, writer: string) => out.set(name, [...(out.get(name) ?? []), writer]);
  for (const [file, names] of Object.entries(namesWrittenByWorkflows(texts)))
    for (const n of names) add(n, file);
  for (const n of manifestWrites(m)) add(n, MANIFEST_WRITER);
  return out;
}

/** Names with more than one writer, each with its writers. */
export function twoWriters(writers: Map<string, string[]>): Array<[string, string[]]> {
  return [...writers].filter(([, w]) => w.length > 1).sort(([a], [b]) => a.localeCompare(b));
}
