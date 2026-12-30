/**
 * What the clip tools share (CLIP-TOOLS-BE). The run log is public, so only our own words, ids, counts and
 * sizes are printed. A failure of the network, the storage or ffmpeg may hold a link, a path or the text
 * inside a bought file: of those only the kind and the number are said.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describeFailure } from '../../src/observability/log-pii';

/** A reason to stop whose words are ours and may be printed. */
export class Stop extends Error {}

export const say = (line: string): void => void process.stdout.write(`${line}\n`);
/** Why it stopped, in words the owner can act on. */
export function reason(err: unknown): string {
  if (err instanceof Stop) return err.message;
  const kind = describeFailure(err);
  const told = /^error=Error( code=other)?$/.test(kind) ? '' : ` (${kind})`;
  return `something did not answer as it should, start the run again, and tell the operator if it comes back${told}`;
}

export async function main(work: (args: string[]) => Promise<void>): Promise<void> {
  try {
    await work(process.argv.slice(2));
  } catch (err) {
    say(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}Stopped: ${reason(err)}.`);
    process.exitCode = 1;
  }
}

/** All a started program gets to know of this one: no secret. */
export const env = { PATH: process.env.PATH ?? '', LC_ALL: 'C.UTF-8' };

/** Starts a program with its arguments as they are: no shell reads them. */
export function run(
  program: string,
  args: readonly string[],
  cwd?: string,
  unread = `${program} cannot read it`,
): Promise<Buffer> {
  const how = { cwd, env, encoding: 'buffer', maxBuffer: 2 ** 28, timeout: 600_000 } as const;
  return new Promise((done, fail) => {
    execFile(program, args, how, (err, out) => {
      if (!err) return done(out);
      return fail(new Stop(err.code === 'ENOENT' ? `${program} is not installed` : unread));
    });
  });
}

/**
 * How ffmpeg and ffprobe open a file: as a film from this disk and nothing else. Without this a playlist
 * that is only named .mp4 could make them open an address or another file.
 */
export const FROM_DISK = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov'];

/** What a run knows about the clips of a folder. It lies in the folder's ".check" and goes nowhere. */
export interface Report {
  /** How many exercises a film was found for. */
  found: number;
  /** Were the ids written out? Then an older clip may be replaced and a taken out one comes back. */
  named: boolean;
  /** By id: the name of its film, why a clip is left out, the check sum of a good clip. */
  films: Record<string, string>;
  leftOut: Record<string, string>;
  good: Record<string, string>;
  /** The ids whose film shows only a close movement, and those whose end does not meet their start. */
  close: string[];
  jumps: string[];
}

export function report(folder: string, change?: Partial<Report>): Report {
  const file = join(folder, '.check', 'report.json');
  let old: Partial<Report> = {};
  try {
    old = JSON.parse(readFileSync(file, 'utf8')) as Report;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const none = { found: 0, named: false, films: {}, leftOut: {}, good: {}, close: [], jumps: [] };
  const now = { ...none, ...old, ...change };
  mkdirSync(dirname(file), { recursive: true });
  if (change) writeFileSync(file, JSON.stringify(now));
  return now;
}
