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
 * A Fly secrets write: `flyctl secrets set` or `flyctl secrets import` (or `fly ...`), with any run
 * of spaces or tabs between the words and any flags (a flag's value included) between the binary
 * and `secrets` (fix round 1, LS C1 and LO N1). Line continuations are joined first (joinedRun).
 */
const WRITE_CALL =
  /\b(?:fly|flyctl)(?:[ \t]+-{1,2}[A-Za-z][\w-]*(?:=\S*|[ \t]+(?!-|secrets\b)\S+)?)*[ \t]+secrets[ \t]+(?:set|import)\b/;
/** NAME= in every form a run: script writes it: NAME=..., "NAME=...", 'NAME=...' or (NAME=... */
const NAME_EQ = /(?:^|[\s"'(])([A-Z][A-Z0-9_]*)=/g;

/** A run: script without its comment lines, each line continuation joined into one line. */
export function joinedRun(run: string): string {
  return run
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
    .replace(/\\\r?\n/g, ' ');
}

/**
 * The Fly names each workflow writes, by file, from the workflows' own text: every NAME= in a step
 * whose run: script calls `secrets set` or `secrets import` (the call's own arguments, an args
 * array it expands, or the NAME=value lines it pipes to `secrets import`), quoted or not. Comment
 * lines are skipped. Fly Env Sync is left out: it writes the manifest's names (manifestWrites).
 */
export function namesWrittenByWorkflows(texts: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [file, text] of Object.entries(texts)) {
    if (file === ENV_SYNC) continue;
    const wf = parseYaml(text) as { jobs?: Record<string, { steps?: Step[] }> } | null;
    const names = new Set<string>();
    for (const job of Object.values(wf?.jobs ?? {}))
      for (const s of job.steps ?? []) {
        const run = joinedRun(s.run ?? '');
        if (!WRITE_CALL.test(run)) continue;
        for (const m of run.matchAll(NAME_EQ)) names.add(m[1]);
      }
    if (names.size > 0) out[file] = [...names].sort();
  }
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
