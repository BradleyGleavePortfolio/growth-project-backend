/**
 * B-test LO-1321-1b, B1 (PR #1321 round 1): the replacement in "Before PR
 * #1316 deploys" keeps the Stripe mode of the destination it replaces.
 *
 * The check before PR #1316 deploys reads every destination whose endpoint is
 * the production address in live mode and in test mode. When one fails, fix
 * step 1 makes "a new destination with the same Events from, the same events
 * and the production address", with "section 2.2's steps" (whose step 1 says
 * "For production, ... switch it to live mode first") or by the operator's
 * "live mode call". It never says the replacement is made in the same Stripe
 * mode as the destination it replaces. Followed as written for a failing test
 * mode destination while production holds test values, the owner makes a live
 * mode replacement, its live signing secret goes in "as section 7 says" (a
 * live `STRIPE_WEBHOOK_SECRET` next to test keys, against section 2.2 step 8,
 * whose one exception is destination 2's secret), the test mode events then
 * get a 400, and step 3 disables the old test mode destination: the new one
 * does not "carry the same events".
 *
 * The correct step: the replacement is made in the same Stripe mode as the
 * destination it replaces (or the step says what happens to a test mode one).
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

describe('LO-1321-1b B1: the version fix keeps the replaced destination in its own Stripe mode', () => {
  const setup = read('docs/stripe-setup.md');

  it('B1a the check reads test mode destinations too, so the fix order must say which mode a replacement is made in', () => {
    const raw = section(setup, /^#### .*PR #1316 deploys/);
    // The check itself covers test mode destinations that send to production.
    expect(flat(raw)).toMatch(/https:\/\/dashboard\.stripe\.com\/test\/webhooks/);
    const at = raw.indexOf('If one does not pass');
    expect(at).toBeGreaterThan(0);
    const fix = steps(raw.slice(at)).map(flat);
    const replacement = fix.find((s) => /[Mm]ake the replacement/.test(s)) ?? '';
    expect(replacement).toMatch(/[Mm]ake the replacement/);
    // The step that makes the replacement keeps the old destination's mode
    // (or says what a test mode one gets): without it, section 2.2's steps
    // and "a live mode call" make every replacement a live mode one.
    expect([replacement.slice(0, 80), /same (?:Stripe )?mode|test mode/.test(replacement)]).toEqual(
      [replacement.slice(0, 80), true],
    );
  });
});
