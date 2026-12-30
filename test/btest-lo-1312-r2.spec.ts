/**
 * BTEST LO-1312-r2 B1 (audit LO round 2 of b#1312, head f86f2c4b): the owner's
 * destination 2 steps must never wait for PR #1313, or the live switch can
 * never start.
 *
 * The ruled order (OR-1221-Q1) is: the owner adds destination 2 and saves
 * STRIPE_CONNECT_WEBHOOK_SECRET in production-secrets; only then the Connect
 * path PR (b#1311) merges, because every Fly Env Sync plan fails closed while
 * that secret is missing ("Destination 2 goes live" step 3 says so too). The
 * publishable key path PR (b#1313) is stacked on b#1311, so it merges only
 * after b#1311. And "The live switch" step 1 waits for b#1313.
 *
 * Fix round 1 added a gate to "Destination 2 goes live": on its own only when
 * production already holds live values, otherwise the live switch does its
 * steps 1 and 2, which the live switch does at its step 6, after its step 1
 * wait for PR #1313. With test values in production, followed as written:
 * live switch step 1 waits for b#1313, b#1313 waits for b#1311, b#1311 waits
 * for the owner's save, and the save waits for live switch step 6. The live
 * switch can never start, so no live payment or payout ever moves. Section
 * 2.2 step 8 and docs/connect-setup.md step 6 do not have the gate, so the
 * three places also disagree.
 *
 * Either fix passes: no place holds destination 2 for the live switch or for
 * production's Stripe mode (the ruled order; the server only tries the
 * Connect secret as one more signing secret), or the live switch does
 * destination 2 before its PR #1313 wait.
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

/** The top-level numbered steps of a Markdown text, each with its indented lines. */
function steps(text: string): string[] {
  const out: string[] = [];
  let cur: string[] | null = null;
  for (const line of text.split('\n')) {
    if (/^\d+\. /.test(line)) {
      if (cur) out.push(cur.join('\n'));
      cur = [line];
    } else if (cur && (line === '' || /^\s/.test(line))) {
      cur.push(line);
    } else if (cur) {
      out.push(cur.join('\n'));
      cur = null;
    }
  }
  if (cur) out.push(cur.join('\n'));
  return out;
}

/** The text that leads into a destination 2 order: from its start to its step 1. */
function leadIn(where: string, text: string, from: RegExp): string {
  const start = text.search(from);
  const first = text.search(/1\. Add destination 2/);
  expect([where, start >= 0, first > start]).toEqual([where, true, true]);
  return text.slice(start, first);
}

const CONDITION = /\b(?:only when|only once|only after|otherwise|until|unless|wait|not before)\b/i;
const LIVE_HOLD = /live switch|production[^.;]*\blive (?:values|mode|keys?)\b/i;

/** The sentences of a lead-in that hold the owner's steps for the live switch or production's mode. */
function holds(text: string): string[] {
  return text.split(/(?<=[.;:])\s+/).filter((s) => CONDITION.test(s) && LIVE_HOLD.test(s));
}

describe('BTEST LO-1312-r2 B1: the owner can save the Connect secret before PR #1313 merges', () => {
  it('B1a no destination 2 order waits for the live switch while the live switch waits for PR #1313 first', () => {
    const setup = read('docs/stripe-setup.md');
    const connect = read('docs/connect-setup.md');
    const s22 = flat(steps(section(setup, /^### 2\.2 /))[7] ?? '');
    const places: Array<[string, string]> = [
      [
        'stripe-setup 2.2 step 8',
        leadIn('stripe-setup 2.2 step 8', s22, /Destination 2 goes live in one order/),
      ],
      [
        'stripe-setup "Destination 2 goes live"',
        leadIn(
          'stripe-setup "Destination 2 goes live"',
          flat(section(setup, /^#### Destination 2 goes live/)),
          /Destination 2 goes live/,
        ),
      ],
      [
        'connect-setup step 6',
        leadIn(
          'connect-setup step 6',
          flat(section(connect, /^### 6\. /)),
          /Destination 2 goes live in one order/,
        ),
      ],
    ];
    const held = places
      .map(([where, text]) => [where, holds(text)] as const)
      .filter(([, h]) => h.length > 0);

    const live = steps(section(setup, /^#### The live switch/)).map(flat);
    const waitsForPr1313 = live.findIndex((s) => /#1313/.test(s));
    const doesDestination2 = live.findIndex(
      (s) =>
        (/Destination 2 goes live/.test(s) && /steps? 1 (?:and|to) 2/.test(s)) ||
        /owner saves[^.]*`STRIPE_CONNECT_WEBHOOK_SECRET`/.test(s),
    );
    const cycle = held.length > 0 && waitsForPr1313 >= 0 && doesDestination2 > waitsForPr1313;

    expect({
      heldForTheLiveSwitch: held,
      liveSwitchStepThatWaitsForPr1313: waitsForPr1313 + 1,
      liveSwitchStepThatDoesDestination2: doesDestination2 + 1,
      cycle,
    }).toEqual(expect.objectContaining({ cycle: false }));
  });
});
