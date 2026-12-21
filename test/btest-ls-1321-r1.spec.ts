/**
 * B-TEST LS-1321-1 B1 (growth-project-backend#1321 at b4f48d74, review round 1).
 *
 * docs/stripe-setup.md, "Before PR #1316 deploys": the owner checks every
 * destination whose endpoint is the production address, in live mode and in
 * test mode, and the fix for one that does not pass saves its replacement's
 * signing secret "as section 7 says for its destination". Section 7 writes
 * that secret into the one server value of that destination
 * (`STRIPE_WEBHOOK_SECRET` or `STRIPE_CONNECT_WEBHOOK_SECRET`). For a
 * destination whose secret production does not hold (a test mode destination
 * 2 once live destination 2 is in, live destination 1 before the live switch,
 * a test mode destination after the live switch's step 11), that save puts a
 * secret of the other Stripe mode over the one production uses, against
 * section 2.2 step 8, and every event of the destination production uses
 * then gets a 400.
 *
 * The correct step: only a destination whose signing secret production holds
 * now gets its replacement's secret saved; any other gets no secret saved.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const setup = fs.readFileSync(path.join(ROOT, 'docs/stripe-setup.md'), 'utf8');
/** Markdown with every run of whitespace made one space, so wrapping never matters. */
const flat = (s: string): string => s.replace(/\s+/g, ' ');
/** Whole sentences of a flat text: split only after a full stop. */
const sentencesOf = (text: string): string[] => text.split(/(?<=\.)\s+(?=[A-Z(`"*])/);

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

describe('B-TEST LS-1321-1 B1: the PR #1316 fix saves a replacement secret only for a destination production uses', () => {
  const text = flat(section(setup, /^#### .*PR #1316 deploys/));
  const sentences = sentencesOf(text);

  it('B1a the sentence that sends the replacement secret through section 7 holds only for a destination whose secret production holds now', () => {
    const save = sentences.find((s) => /section 7/.test(s) && /signing secret/.test(s));
    expect([save !== undefined]).toEqual([true]);
    expect([save, /production (?:holds|already holds|uses)/.test(save as string)]).toEqual([
      save,
      true,
    ]);
  });

  it('B1b a destination whose secret production does not hold gets no secret saved, live destination 1 before the live switch and a test mode destination after it named', () => {
    const rule = sentences.find(
      (s) =>
        /(?:does not|doesn't) (?:hold|use)/.test(s) &&
        /no (?:signing )?secret|not saved|saves? no|never saved/.test(s),
    );
    expect([rule !== undefined]).toEqual([true]);
    expect(text).toMatch(
      /live destination 1[^.]*before the live switch|before the live switch[^.]*live destination 1/,
    );
    expect(text).toMatch(
      /test mode destination[^.]*after the live switch|after the live switch[^.]*test mode destination/,
    );
  });
});
