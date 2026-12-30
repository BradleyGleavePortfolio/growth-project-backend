/**
 * BTEST LS-1312-r1 B1 (audit LS round 1 of b#1312, head a7e9192b): the live
 * secret key must never be on screen before the screen guard.
 *
 * Stripe shows a live secret key the moment it is made or rotated: its API keys
 * guide says that when a secret key is created in live mode "Stripe displays it
 * one time", and after Rotate key "Click the key value to copy it". So the guard
 * (no one else can see the screen, nothing is recording or sharing it) has to
 * come before the click that makes or rotates the key. Placed after that click,
 * the key is already showing to anyone watching a shared screen or a recording.
 *
 * At the head the guard comes one step late in docs/stripe-setup.md "Make the
 * live secret key" (step 6, after step 5's Create key) and in
 * docs/runbooks/secrets-rotation.md STRIPE_SECRET_KEY (step 3, after Rotate
 * key), and docs/runbooks/incident-secrets-leak.md "Stripe key compromised" has
 * no guard at all.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Markdown with every run of whitespace made one space, so wrapping never matters. */
const flat = (s: string): string => s.replace(/\s+/g, ' ');

/** The text of one Markdown section, heading included, to the next heading of the same or a higher level. */
function section(doc: string, heading: RegExp): string {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  expect([String(heading), start >= 0]).toEqual([String(heading), true]);
  const level = (lines[start].match(/^#+/) as RegExpMatchArray)[0].length;
  const end = lines.findIndex(
    (l, i) =>
      i > start && /^#+ /.test(l) && (l.match(/^#+/) as RegExpMatchArray)[0].length <= level,
  );
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

const SCREEN = /no one else (?:can see|sees|seeing) the screen/;
const RECORDING = /nothing (?:is )?recording or sharing it/;

/** Both halves of the screen guard appear before the click that puts the key on screen. */
function guardBefore(where: string, text: string, shows: RegExp): void {
  const at = text.search(shows);
  expect([where, String(shows), at >= 0]).toEqual([where, String(shows), true]);
  const screen = text.search(SCREEN);
  const recording = text.search(RECORDING);
  expect([where, 'screen guard before the key shows', screen >= 0 && screen < at]).toEqual([
    where,
    'screen guard before the key shows',
    true,
  ]);
  expect([where, 'recording guard before the key shows', recording >= 0 && recording < at]).toEqual(
    [where, 'recording guard before the key shows', true],
  );
}

describe('BTEST LS-1312-r1 B1: the live secret key is never on screen before the screen guard', () => {
  it('B1a stripe-setup "Make the live secret key": the guard comes before Create key', () => {
    const make = flat(section(read('docs/stripe-setup.md'), /^#### Make the live secret key/));
    guardBefore('Make the live secret key', make, /click \*\*Create key\*\*/);
  });

  it('B1b secrets-rotation STRIPE_SECRET_KEY: the guard comes before Rotate key', () => {
    const rotate = flat(
      section(read('docs/runbooks/secrets-rotation.md'), /^### STRIPE_SECRET_KEY/),
    );
    guardBefore('secrets-rotation STRIPE_SECRET_KEY', rotate, /\*\*Rotate key\*\*/);
  });

  it('B1c incident-secrets-leak "Stripe key compromised": the guard comes before Rotate key', () => {
    const doc = read('docs/runbooks/incident-secrets-leak.md');
    const start = doc.indexOf('**Stripe key compromised:**');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = doc.indexOf('\n**', start + 1);
    const block = flat(doc.slice(start, next === -1 ? undefined : next));
    guardBefore('incident Stripe key compromised', block, /\*\*Rotate key\*\*/);
  });
});
