/**
 * B-test LO-1321-2, B1 (PR #1321 review round 2): a test mode replacement in
 * "Before PR #1316 deploys" is rolled and saved on the test mode page.
 *
 * Fix round 1 makes the replacement "in the same Stripe mode as the one it
 * replaces (a test mode one on <https://dashboard.stripe.com/test/webhooks>,
 * not in live mode)". Then the same step sends that destination through
 * section 7 twice: the operator's API path has the owner roll its secret
 * "(section 7 for its destination ...)", and "Its signing secret goes in as
 * section 7 says for its destination only when production holds the old
 * destination's secret now: destination 1 of the Stripe mode production
 * holds". While production holds test values that is a test mode destination
 * 1, the likeliest one to fail the check. Section 7's steps are written for
 * live mode only: 7.1 step 1 opens <https://dashboard.stripe.com/webhooks>
 * (the live mode page), clicks "destination 1 (Your account)" and rolls it,
 * step 3 saves that destination's new secret as `STRIPE_WEBHOOK_SECRET`, and
 * step 4 runs Fly Secrets Set. Followed by its links with a live destination 1
 * at the production address (a state the check and live switch step 5
 * expect), a live signing secret goes onto production next to test keys:
 * every test mode platform event then gets a 400, the old test destination's
 * too, and fix step 1's own Delivered check fails only after the value is on
 * Fly. With no live destination 1 there, the step cannot be followed by its
 * links at all.
 *
 * The correct step: every sentence of fix step 1 that sends the destination
 * through section 7 names the webhooks page of its own Stripe mode (or
 * section 7 itself names the test mode page for a test mode destination).
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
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

/** Whole sentences of a flat text: split only after a full stop. */
const sentencesOf = (text: string): string[] => text.split(/(?<=\.)\s+(?=[A-Z(`"*])/);

const TEST_WEBHOOKS = /dashboard\.stripe\.com\/test\/webhooks/;
/** Words that tie a step to the destination's own Stripe mode. */
const OWN_MODE = /\b(?:its own|that|its) (?:Stripe )?mode\b/;

describe('B-test LO-1321-2: a test mode replacement goes through section 7 on the test mode page', () => {
  it('B1 every sentence of fix step 1 that sends the replacement through section 7 names its own mode or page, or section 7 names the test mode page', () => {
    const setup = read('docs/stripe-setup.md');
    const check = section(setup, /^#### .*PR #1316 deploys/);
    const at = check.indexOf('If one does not pass');
    expect(at).toBeGreaterThan(0);
    const replacement =
      steps(check.slice(at))
        .map(flat)
        .find((s) => /[Mm]ake the replacement/.test(s)) ?? '';
    // Fix round 1 (b): a replacement can be a test mode one.
    expect(replacement).toMatch(TEST_WEBHOOKS);
    const viaSection7 = sentencesOf(replacement).filter((s) => /\bsection 7\b/.test(s));
    expect(viaSection7.length).toBeGreaterThan(0);
    // Section 7's own steps open the live mode page and name no test mode one.
    const seven = flat(section(setup, /^## 7\. /));
    const sevenHasTestPage = TEST_WEBHOOKS.test(seven);
    for (const s of viaSection7) {
      const ownMode = TEST_WEBHOOKS.test(s) || OWN_MODE.test(s);
      expect([s.slice(0, 100), sevenHasTestPage || ownMode]).toEqual([s.slice(0, 100), true]);
    }
  });
});
