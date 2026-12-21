/**
 * STRIPE-DOCS-FOLLOWUP-2-BE (item 23, #ALM-E130, #ALM-E128, #ALM-E129): the
 * Stripe steps the owner follows to switch payments to live mode stay true
 * after PR #1316 (the server takes only events of its pinned API version
 * family) and the third review round of PR #1312. Doc pins only; no product
 * code changes.
 *
 * V1 (b#1316 follow-up 3) connect-setup step 5 no longer says a version move
 *    "will not break anything": the server takes only its pinned family, any
 *    other version gets a 400 on every event, and the owner never changes a
 *    destination's or the account's default version without the operator.
 * V2 (LO-1316-2 N1, LS-1316-1 C2/C3) the account's default API version is
 *    checked, by a direct link, before either destination is made; in the
 *    family it is picked, otherwise the owner stops and tells the operator.
 *    stripe-setup 2.2's API version step and each destination 2 order agree.
 * V3 (b#1316 owner check) before PR #1316 deploys, every destination that
 *    sends to production reads the pinned family; the fix order is a
 *    replacement first, then the resend, then the old one disabled; a resend
 *    by Stripe's CLI is an operator step with the owner's go-ahead.
 * V4 (LS-1312-3 C3, LO-1312-3 N4) destination 2's true mode rule; live mode
 *    in 2.2 step 1; live switch step 9's skip names step 7; destination 2's
 *    last check names a time and a person.
 * V5 (LO-1312-3 C1, LS-1312-3 C1) the refusal remedies point at the right
 *    fix; no live switch sentence can be read as expiring other live keys.
 * V6 (LS-1312-3 C2, LO-1312-3 N1) the test-mode ids check names every table
 *    and column that holds a Stripe id, with a count each.
 * V7 (LS-1312-3 C5, LO-1312-3 N2) live switch step 1 names PR #1313's own
 *    save and has no way to start without the mode check.
 * V8 (LO-1312-3 C2, LS-1312-3 C4) the meaning mutations that stayed green
 *    (W-when, W-after, ids-nowait, restricted-ok, X1, X1b, X2, X3, X4, X9,
 *    X10, X11, X12) now go red.
 * V9 (N items, Stripe lines only) platform-not-enabled remedy, deploy-runbook
 *    section 6 step 4, rotation through the production-secrets environment,
 *    the 400 row, README's deploy step, a value seen mid-switch, links in
 *    connect-setup steps 2 to 5, and the disconnect record after PR #1315.
 *
 * Fix round 1 (FIX-1321-1, operator DECISION after review round 1):
 * LS-B1a, LS-B1b (copied from btest/LS-1321-r1 at 0b93e77d) and LO-B1a
 *    (copied from btest/LO-1321-r1b at ea0a14d0): the PR #1316 fix saves a
 *    replacement's secret only for a destination whose secret production
 *    holds now, and makes the replacement in the replaced one's Stripe mode.
 * LO-C3, LO-C2, LS-C6, LS-C3, LS-C5, LS-C2: one case per small item; LS C1
 *    widens V6's extra list.
 * PINS-1 to PINS-3 (LO C1, LS C4): the version rule is read from every
 *    sentence, so each meaning mutation the seats listed goes red.
 *
 * Fix round 2 (FIX-1321-2, operator DECISION after review round 2):
 * R2-a (copied from btest/LO-1321-r2 at 13de32f3, case B1): fix step 1 sends
 *    a replacement's roll and save through section 7 on the webhooks page of
 *    its own Stripe mode.
 * R2-b, R2-c, R2-e, R2-f: one case per item that changes doc text (LS C2;
 *    LS C3 = LO C2; LO C3 = LS N2; LS N4, LS N5, LO N2).
 * PINS-4, and LO-C2 and PINS-1 widened (LS C1, LO C1): each meaning mutation
 *    the seats listed (LS Z1, Z2, Z3, Z5, Z7, Z8; LO L3, L7, L8) goes red.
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

/** Index of each pattern in `text`; each must be found. */
function positions(text: string, patterns: RegExp[]): number[] {
  return patterns.map((p) => {
    const at = text.search(p);
    expect([String(p), at >= 0]).toEqual([String(p), true]);
    return at;
  });
}

/** The positions rise: the patterns appear in the order given. */
function inOrder(where: string, at: number[]): void {
  expect([where, at]).toEqual([where, [...at].sort((a, b) => a - b)]);
}

/** Whole sentences of a flat text: split only after a full stop. */
const sentencesOf = (text: string): string[] => text.split(/(?<=\.)\s+(?=[A-Z(`"*])/);

/** The one whole sentence that holds a pattern's first match; it must be found. */
function sentenceWith(where: string, text: string, p: RegExp): string {
  const s = sentencesOf(text).find((x) => p.test(x));
  expect([where, String(p), s !== undefined]).toEqual([where, String(p), true]);
  return s as string;
}

/** Every pattern matches the text. */
function holdsAll(where: string, text: string, patterns: RegExp[]): void {
  for (const p of patterns)
    expect([where, String(p), p.test(text)]).toEqual([where, String(p), true]);
}

/** The text of a destination 2 place before its step 1. */
function beforeStep1(where: string, text: string): string {
  const at = text.search(/\b1\. Add destination 2/);
  expect([where, at > 0]).toEqual([where, true]);
  return text.slice(0, at);
}

/** Markdown with the blockquote marker taken off each line. */
const unquote = (s: string): string => s.replace(/^>[ \t]?/gm, '');

/** Paragraphs and list items of a Markdown text, each made flat. */
function blocks(text: string): string[] {
  return text
    .split(/\n[ \t]*\n|\n(?=[ \t]*(?:\d+\.|-) )/)
    .map(flat)
    .filter((b) => b.trim() !== '');
}

const WORKBENCH = 'https://dashboard.stripe.com/workbench/overview';
const WEBHOOKS = 'https://dashboard.stripe.com/webhooks';
const TEST_WEBHOOKS = 'https://dashboard.stripe.com/test/webhooks';
/** A command a doc could put in an owner step. */
const COMMAND = /`(?:stripe|curl|fly|flyctl|gh) [a-z-]/;

/** Every column of prisma/schema.prisma that holds a Stripe id, by model. */
function stripeIdColumns(): Map<string, string[]> {
  const schema = read('prisma/schema.prisma');
  const out = new Map<string, string[]>();
  let model = '';
  for (const line of schema.split('\n')) {
    const m = line.match(/^model (\w+) \{/);
    if (m) model = m[1];
    const f = line.match(/^\s+([a-z_]*stripe_[a-z_]*(?:id|account))\s/);
    // Five more columns hold a Stripe id without "stripe" in the name
    // (LS-1321-1 C1, LO-1321-1b N1); `CronLease.cursor` holds one in its row
    // `sfee-invoice-backfill-cursor` (the paid-invoice backfill's last invoice).
    const extra =
      (model === 'ChargeSettlement' && /^\s+reconcile_dispute_id\s/.test(line)) ||
      (model === 'ClientBillingOperation' && /^\s+setup_intent_id\s/.test(line)) ||
      (model === 'CronLease' && /^\s+cursor\s/.test(line)) ||
      (model === 'ConnectCustomer' && /^\s+default_payment_method_id\s/.test(line)) ||
      (model === 'ChargeDispute' && /^\s+balance_transaction_id\s/.test(line));
    const name = f ? f[1] : extra ? line.trim().split(/\s+/)[0] : null;
    if (model && name) out.set(model, [...(out.get(model) ?? []), name]);
  }
  return out;
}

describe('STRIPE-DOCS-FOLLOWUP-2-BE: the live mode steps stay true after PR #1316 and round 3', () => {
  const setup = read('docs/stripe-setup.md');
  const connect = read('docs/connect-setup.md');
  const runbook = read('docs/deploy-runbook.md');
  const readme = read('README.md');
  const s22 = () => section(setup, /^### 2\.2 /);
  const step2 = (n: number) => flat(steps(s22())[n - 1] ?? '');
  /** The text of 2.2 before its own step 1. */
  const s22Lead = () => flat(s22().split(/\n1\. /)[0]);
  const connectStep = (n: number) => flat(section(connect, new RegExp(`^### ${n}\\. `)));
  const goesLive = () => flat(section(setup, /^#### Destination 2 goes live/));
  const liveRaw = () => steps(section(setup, /^#### The live switch/));
  const live = () => liveRaw().map(flat);
  const setIndex = (l: string[]) =>
    l.findIndex((s) => /runs \*\*Fly Secrets Set \(operator\)\*\*/.test(s));
  /** Each destination 2 order, from its step 1 to its end, as numbered items. */
  const orders = (): Array<[string, string[]]> => {
    const items = (raw: string) =>
      raw
        .slice(raw.search(/\n\s*1\. Add destination 2/))
        .split(/\n(?=\s*\d+\. )/)
        .map(flat)
        .filter((s) => /^\s*\d+\. /.test(s));
    return [
      ['stripe-setup 2.2 step 8', items(steps(s22())[7] ?? '')],
      ['stripe-setup section 3', items(section(setup, /^#### Destination 2 goes live/))],
      ['connect-setup step 6', items(section(connect, /^### 6\. /))],
    ];
  };
  const leadIns = (): Array<[string, string]> => [
    ['stripe-setup 2.2 step 8', beforeStep1('2.2 step 8', step2(8))],
    ['stripe-setup section 3', beforeStep1('section 3', goesLive())],
    ['connect-setup step 6', beforeStep1('connect step 6', connectStep(6))],
  ];

  it('V1 connect-setup step 5: only the pinned family is taken, any other version is a 400 on every event, no version change without the operator', () => {
    const step5 = connectStep(5);
    expect(step5).not.toMatch(/will not break anything/);
    expect(step5).not.toMatch(/webhooks carry the version we requested/);
    expect(step5).toMatch(/`2024-09-30\.acacia`/);
    const only = sentenceWith('connect step 5', step5, /takes only events/);
    holdsAll('family', only, [/\bfamily\b/, /`\.acacia`/, /PR #1316/]);
    const other = sentenceWith('connect step 5', step5, /any other (?:API )?version/);
    holdsAll('400', other, [/\b400\b/, /every event/]);
    const never = sentenceWith('connect step 5', step5, /[Nn]ever change/);
    holdsAll('never change', never, [
      /destination's (?:API )?version/,
      /account's default (?:API )?version/,
      /without the operator/,
    ]);
  });

  it('V2 the default API version is checked by link before either destination is made; in the family it is picked, otherwise the owner stops', () => {
    const places: Array<[string, string]> = [
      ['connect-setup step 5', connectStep(5)],
      ['stripe-setup 2.2 before step 1', s22Lead()],
    ];
    for (const [where, text] of places) {
      holdsAll(where, text, [new RegExp(WORKBENCH.replace(/[./]/g, '\\$&')), /\(Default\)/]);
      const pick = sentenceWith(where, text, /If it ends in `\.acacia`/);
      holdsAll(where, pick, [/\bpick it\b/, /each destination/]);
      const stop = sentenceWith(where, text, /(?:does not|doesn't) end in `\.acacia`/);
      holdsAll(where, stop, [/\bstop\b/, /no destination/, /tell the operator/]);
      expect([where, text]).toEqual([where, expect.stringMatching(/no API call and no command/)]);
      expect([where, COMMAND.test(text)]).toEqual([where, false]);
    }
    // The check comes before the first destination is made in each doc.
    const c = connect.indexOf(WORKBENCH);
    expect([c > 0, c < connect.search(/^### 6\. /m)]).toEqual([true, true]);
    const s = s22();
    expect([s.indexOf(WORKBENCH) > 0, s.indexOf(WORKBENCH) < s.search(/\n1\. /)]).toEqual([
      true,
      true,
    ]);
    // 2.2's API version step says the same: the default when in the family,
    // never the latest, otherwise stop.
    const step4 = step2(4);
    holdsAll('2.2 step 4', step4, [
      /`2024-09-30\.acacia`/,
      /ends in `\.acacia`/,
      /\bstop\b/,
      /tell the operator/,
      /[Nn]ever[^.]*latest/,
    ]);
    // Each destination 2 order says it at its step 1 (the stop goes to the
    // operator without the words R3 keeps for step 2).
    for (const [where, list] of orders()) {
      holdsAll(where, list[0] ?? '', [/`\.acacia`/, /\bstop\b/, /operator/]);
      expect([where, /tell the operator/.test(list[0] ?? '')]).toEqual([where, false]);
    }
  });

  it('V3 before PR #1316 deploys, every destination that sends to production reads the family; the fix is replacement, resend, then disable', () => {
    const raw = section(setup, /^#### .*PR #1316 deploys/);
    const text = flat(raw);
    holdsAll('owner check', text, [
      new RegExp(WEBHOOKS.replace(/[./]/g, '\\$&') + '\\b'),
      new RegExp(TEST_WEBHOOKS.replace(/[./]/g, '\\$&')),
      /\*\*Your account\*\*/,
      /\*\*Connected accounts\*\*/,
      /`2024-09-30\.acacia`/,
      /production address/,
      /stripe_webhook_api_version_refused/,
    ]);
    const deploy = sentenceWith('owner check', text, /\*\*Fly Deploy\*\*/);
    expect(deploy).toMatch(/every one|all of them|each one/);
    // The fix order: a replacement on the right version first, then the
    // resend, then the old destination disabled; never disabled first.
    inOrder(
      'fix order',
      positions(text, [
        /[Mm]ake the replacement[^.]*first/,
        /stripe events resend/,
        /disables? the old destination/,
      ]),
    );
    expect(text).toMatch(/[Nn]ever disable[^.]*first/);
    expect(text).toMatch(/[Nn]o Stripe page says which destination[^.]*\*\*Resend\*\*/);
    // A CLI resend is the operator's, a live mode call, with the owner's
    // go-ahead first; no owner step holds a command.
    const list = steps(raw).map(flat);
    const resend = list.find((s) => /stripe events resend/.test(s)) as string;
    holdsAll('resend step', resend, [/^\d+\. The operator/, /owner's go-ahead/, /live mode/]);
    for (const s of list.filter((x) => COMMAND.test(x)))
      expect([s.slice(0, 60), /^\d+\. The operator/.test(s)]).toEqual([s.slice(0, 60), true]);
    // Section 10's 4xx row and deploy-runbook's 400 row name the refusal.
    const row10 = flat(section(setup, /^## 10\. /));
    expect(sentenceWith('section 10', row10, /api_version_refused/)).toMatch(/PR #1316/);
  });

  it('V4 destination 2 mode rule, live mode at 2.2 step 1, step 9 skips only with step 7, and the last check names a time and a person', () => {
    // Stripe's Connect webhooks guide: a live mode Connect destination also
    // gets connected accounts' test mode events; a sandbox needs its own.
    for (const [where, text] of [
      ['stripe-setup 2.2', flat(s22())],
      ['connect-setup step 6', connectStep(6)],
    ] as const) {
      expect([where, text]).toEqual([
        where,
        expect.stringMatching(
          /[Dd]estination 2 made in live mode also (?:sends|gets)[^.]*test mode events/,
        ),
      ]);
      expect([where, text]).toEqual([where, expect.stringMatching(/sandbox[^.]*its own/)]);
    }
    // The safety reason in "Destination 2 goes live" covers test mode events too.
    expect(beforeStep1('section 3', goesLive())).toMatch(/test mode event/);
    // 2.2 step 1 (used by "Destination 2 goes live") switches to live mode.
    expect(step2(1)).toMatch(/sandbox or test mode[^.]*switch it to live mode/);
    for (const [where, list] of orders())
      expect([where, list[0] ?? '']).toEqual([where, expect.stringMatching(/live mode/)]);
    // Step 9's skip names step 7 (X10).
    const l = live();
    const sync = l.findIndex((s) => /\*\*Fly Env Sync \(operator\)\*\*/.test(s));
    const skips = sentencesOf(l[sync] ?? '').filter((s) => /\b[Ss]kip/.test(s));
    expect(skips.length).toBeGreaterThan(0);
    for (const s of skips) expect([s, /only when step 7 was skipped/.test(s)]).toEqual([s, true]);
    // Destination 2's first live check: who and when.
    for (const [where, text] of [
      ['live switch last step', l[l.length - 1] ?? ''],
      ['"Destination 2 goes live" step 5', orders()[1][1][4] ?? ''],
    ]) {
      const s = sentenceWith(where, text, /first coach/);
      holdsAll(where, s, [
        /[Tt]he operator/,
        /on the day/,
        /destination 2's \*\*Event deliveries\*\*/,
      ]);
    }
  });

  it('V5 each refusal remedy points at the fix that works; no sentence reads as expiring other live keys', () => {
    const l = live();
    const set = setIndex(l);
    const step10 = l[set] ?? '';
    expect(step10).not.toMatch(/from the page the error names \(step 4 or step 8/);
    expect(
      sentenceWith('step 10', step10, /`STRIPE_PUBLISHABLE_KEY`[^.]*saves that key again/),
    ).toMatch(/https:\/\/dashboard\.stripe\.com\/apikeys/);
    const secret = sentenceWith('step 10', step10, /never shows[^.]*again/);
    holdsAll('step 10 secret key', secret, [
      /`STRIPE_SECRET_KEY`/,
      /"Make the live secret key" step 9/,
    ]);
    // Step 13: the reason in the log picks the fix; "platform not enabled"
    // with any other answer is Connect, never a new key (LS N1).
    const last = l[l.length - 1] ?? '';
    expect(last).not.toMatch(/Then the owner makes a new key/);
    const platform = sentenceWith('step 13', last, /platform not enabled/);
    holdsAll('platform not enabled', platform, [/connect-setup\.md`? steps 1 to 4/, /no new key/]);
    // Step 4: no other key is saved as the secret key, and none is expired.
    const keyStep = l.find((s) => /Make the live secret key/.test(s)) as string;
    expect(keyStep).not.toMatch(/Keep no other key/);
    expect(keyStep).toMatch(/(?:Do not|never) (?:expire|delete)[^.]*another[^.]*key/i);
    // X4: no live switch sentence tells anyone to expire or delete other keys.
    for (const s of sentencesOf(l.join(' ')).filter((x) =>
      /\b(?:expire|delete)\b[^.]*\b(?:other|another)\b[^.]*\bkeys?\b/i.test(x),
    ))
      expect([s, /\b(?:not|never)\b/i.test(s)]).toEqual([s, true]);
  });

  it('V6 the test mode ids check names every table and column that holds a Stripe id, with a count each', () => {
    const l = live();
    const at = l.findIndex((s) => /saved while production held test values/.test(s));
    expect(at).toBeGreaterThanOrEqual(0);
    const raw = liveRaw()[at];
    expect(flat(raw)).toMatch(/count of rows/);
    expect(flat(raw)).toMatch(/`prisma\/schema\.prisma`/);
    const named = new Map<string, string[]>();
    for (const b of raw
      .split(/\n\s+- /)
      .slice(1)
      .map(flat)) {
      const m = b.match(/^`(\w+)`: (.*)$/);
      if (m) named.set(m[1], m[2].match(/`(\w+)`/g)?.map((x) => x.slice(1, -1)) ?? []);
    }
    const want = stripeIdColumns();
    expect(want.size).toBeGreaterThanOrEqual(26);
    for (const [model, cols] of want)
      expect([model, cols.filter((c) => !(named.get(model) ?? []).includes(c))]).toEqual([
        model,
        [],
      ]);
  });

  it('V7 live switch step 1 names PR #1313 own save and has no way to start without the mode check', () => {
    const first = live()[0] ?? '';
    expect(first).not.toMatch(/unless production already holds the live publishable key/);
    expect(first).not.toMatch(/so nothing is saved before this\./);
    const own = sentenceWith('step 1', first, /launch-flags\.md/);
    holdsAll('step 1', own, [/PR #1313/, /publishable key/, /mode production holds now/]);
    expect(first).toMatch(/not a step of this switch/);
    expect(first).toMatch(/no value of this switch is saved before this step/);
  });

  it('V8 the meaning mutations of round 3 go red: holds in lead-ins, one exception, the ruling step, saves before the run, restricted keys, leaks', () => {
    for (const [where, lead] of leadIns()) {
      // X1, LO B1: a plain now, whatever mode production holds.
      expect([where, lead]).toEqual([
        where,
        expect.stringMatching(/\bnow\b[^.]*whatever (?:Stripe )?mode production holds/),
      ]);
      // X1b: the live switch is named only as "before the live switch".
      for (const m of lead.matchAll(/live switch/gi))
        expect([where, lead.slice(Math.max(0, (m.index ?? 0) - 11), m.index)]).toEqual([
          where,
          'before the ',
        ]);
      // W-when, W-after: a sentence that ties the steps to production's live
      // values must say "whatever".
      for (const s of lead
        .split(/(?<=[.;:])\s+/)
        .filter((x) => /production[^.;]*\blive (?:values|mode|keys?)\b/i.test(x)))
        expect([where, s, /whatever/.test(s)]).toEqual([where, s, true]);
    }
    // X2: the one exception names exactly one value.
    for (const [where, text] of [
      ['stripe-setup 2.2 step 8', step2(8)],
      ['connect-setup step 6', connectStep(6)],
    ]) {
      const ex = sentenceWith(where, text, /[Oo]ne exception/);
      expect([where, [...new Set(ex.match(/`STRIPE_[A-Z_]+`/g) ?? [])]]).toEqual([
        where,
        ['`STRIPE_CONNECT_WEBHOOK_SECRET`'],
      ]);
    }
    const l = live();
    const set = setIndex(l);
    expect(set).toBeGreaterThan(0);
    // X3, ids-nowait: the ids ruling holds the Fly Secrets Set step itself.
    const ids = l.find((s) => /saved while production held test values/.test(s)) as string;
    const waits = ids.match(/step (\d+) waits for a ruling/);
    expect([waits?.[1]]).toEqual([String(set + 1)]);
    // X12, X11: destination 1's secret and the publishable key are saved
    // before the run that writes them.
    for (const name of ['STRIPE_WEBHOOK_SECRET', 'STRIPE_PUBLISHABLE_KEY']) {
      const at = l.findIndex((s) => new RegExp(`environment secret \`${name}\``).test(s));
      expect([name, at >= 0 && at < set]).toEqual([name, true]);
    }
    // restricted-ok: every sentence of step 4 that names a restricted key
    // says it turns Connect off.
    const keyStep = l.find((s) => /Make the live secret key/.test(s)) as string;
    const restricted = sentencesOf(keyStep).filter((s) => /restricted/.test(s));
    expect(restricted.length).toBeGreaterThan(0);
    for (const s of restricted) expect([s, /turns Connect off/.test(s)]).toEqual([s, true]);
    // X9: a seen value is rolled at once, in every place that says so.
    const makeKey = flat(section(setup, /^#### Make the live secret key/));
    for (const [where, text] of [
      ['stripe-setup 2.2 step 7', step2(7)],
      ['connect-setup step 6', connectStep(6)],
      ['Make the live secret key', makeKey],
    ]) {
      const leak = sentenceWith(where, text, /treat it as leaked/);
      expect([where, leak]).toEqual([where, expect.stringMatching(/at once/)]);
    }
  });

  it('V9 round 3 notes on Stripe lines: remedies, deploy-runbook, rotation path, README, mid-switch leaks, links, disconnects', () => {
    // LO N3, LS N2: deploy-runbook section 6 step 4 reads the boot log and
    // says destination 2's first live event may come later.
    const r6 = flat(section(runbook, /^## 6\. Stripe/));
    holdsAll('deploy-runbook 6', r6, [
      /Stripe Connect platform check passed/,
      /show Delivered/,
      /first live event[^.]*later/,
    ]);
    // LO N6, LS N5: a Stripe rotation reaches Fly only through the
    // production-secrets environment secret; the 400 row names both secrets
    // and the version refusal.
    const corollary = flat(
      runbook.slice(runbook.indexOf('The corollary:'), runbook.indexOf('The corollary:') + 900),
    );
    expect(corollary).not.toMatch(/update the GitHub Actions secret of the same name/);
    holdsAll('deploy-runbook corollary', corollary, [
      /`production-secrets` environment secret/,
      /repository secret/,
      /\*\*Fly Secrets Set \(operator\)\*\*/,
    ]);
    const row400 = runbook.split('\n').find((x) => /Stripe webhooks 400-ing/.test(x)) as string;
    holdsAll('deploy-runbook 400 row', row400, [
      /`STRIPE_WEBHOOK_SECRET`/,
      /`STRIPE_CONNECT_WEBHOOK_SECRET`/,
      /stripe_webhook_api_version_refused/,
    ]);
    const deployStep = flat(section(readme, /^## Deployment/));
    expect(deployStep).not.toMatch(/against the GitHub Actions secret store/);
    expect(deployStep).toMatch(/Fly Secrets Set \(operator\)[^.]*`production-secrets`/);
    // LS N3: a value seen during the live switch is rolled and saved, with no
    // separate workflow run; the switch's own run carries it.
    const makeKey = flat(section(setup, /^#### Make the live secret key/));
    for (const [where, text] of [
      ['stripe-setup 2.2 step 7', step2(7)],
      ['connect-setup step 6', connectStep(6)],
      ['Make the live secret key', makeKey],
    ]) {
      const mid = sentenceWith(where, text, /[Dd]uring the live switch/);
      holdsAll(where, mid, [
        /\broll/,
        /\bsave/,
        /no separate workflow run/,
        /step 10/,
        /carries it/,
      ]);
    }
    // LO N8: connect-setup steps 2 to 5 open their screens by direct link.
    for (const n of [2, 3, 4, 5])
      expect([n, /<https:\/\/dashboard\.stripe\.com\/[^>\s]+>/.test(connectStep(n))]).toEqual([
        n,
        true,
      ]);
    // LO N7: recording a coach who disconnects needs PR #1315 deployed.
    for (const [where, text] of [
      ['"Destination 2 goes live"', goesLive()],
      ['2.2 destination 2 list', flat(section(setup, /^#### Destination 2: Connected accounts/))],
    ]) {
      const s = sentenceWith(where, text, /disconnect/);
      expect([where, s]).toEqual([where, expect.stringMatching(/PR #1315/)]);
    }
  });

  // Fix round 1. The three B cases are the seats' B-tests, copied as normal
  // tests (the btest branches are never merged).
  const check1316 = () => section(setup, /^#### .*PR #1316 deploys/);

  it('LS-B1a (btest/LS-1321-r1 B1a) the sentence that sends the replacement secret through section 7 holds only for a destination whose secret production holds now', () => {
    const sentences = sentencesOf(flat(check1316()));
    const save = sentences.find((s) => /section 7/.test(s) && /signing secret/.test(s));
    expect([save !== undefined]).toEqual([true]);
    expect([save, /production (?:holds|already holds|uses)/.test(save as string)]).toEqual([
      save,
      true,
    ]);
  });

  it('LS-B1b (btest/LS-1321-r1 B1b) a destination whose secret production does not hold gets no secret saved, live destination 1 before the live switch and a test mode destination after it named', () => {
    const text = flat(check1316());
    const rule = sentencesOf(text).find(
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

  it('LO-B1a (btest/LO-1321-r1b B1a) the check reads test mode destinations too, so the fix order says which mode a replacement is made in', () => {
    const raw = check1316();
    expect(flat(raw)).toMatch(/https:\/\/dashboard\.stripe\.com\/test\/webhooks/);
    const at = raw.indexOf('If one does not pass');
    expect(at).toBeGreaterThan(0);
    const fix = steps(raw.slice(at)).map(flat);
    const replacement = fix.find((s) => /[Mm]ake the replacement/.test(s)) ?? '';
    expect(replacement).toMatch(/[Mm]ake the replacement/);
    expect([replacement.slice(0, 80), /same (?:Stripe )?mode|test mode/.test(replacement)]).toEqual(
      [replacement.slice(0, 80), true],
    );
    // Added by FIX-1321-1: (a)'s case list in the same step also says "test
    // mode", so the replacement's own sentence and the operator's API call
    // must name the mode themselves (undoing (b) alone then goes red).
    const own = sentencesOf(replacement);
    const made = own.find((s) => /[Mm]ake the replacement/.test(s)) ?? '';
    expect([made.slice(0, 80), /same (?:Stripe )?mode/.test(made)]).toEqual([
      made.slice(0, 80),
      true,
    ]);
    const api = own.find((s) => /through Stripe's API/.test(s)) ?? '';
    expect([api.slice(0, 80), /through Stripe's API in that mode/.test(api)]).toEqual([
      api.slice(0, 80),
      true,
    ]);
  });

  it('LO-C3 "Make the live secret key" step 9 starts with step 1\'s screen check, so every path into it (live switch steps 10 and 13) is guarded', () => {
    const keySteps = steps(section(setup, /^#### Make the live secret key/)).map(flat);
    const roll = keySteps.find((s) => /\*\*Rotate key\*\*/.test(s)) ?? '';
    inOrder('step 9', positions(roll, [/step 1's check/, /see the screen/, /\*\*Rotate key\*\*/]));
    // The live switch sends the owner to that step to roll the key.
    for (const n of [10, 13])
      expect([n, /"Make the live secret key" step 9/.test(live()[n - 1] ?? '')]).toEqual([n, true]);
  });

  it('LO-C2 every Fly Deploy step of the Stripe docs that may carry PR #1316 deploys it only after "Before PR #1316 deploys" passed', () => {
    const places: Array<[string, string]> = [
      ['stripe-setup', setup.replace(check1316(), '')],
      ['connect-setup', connect],
      ['deploy-runbook section 6', section(runbook, /^## 6\. Stripe/)],
    ];
    let seen = 0;
    // Fix round 2 (LS Z3): the deploy waits until the check has passed, not
    // until it started; the check's name may carry a pointer before "passed".
    const waits =
      /only after "Before PR #1316 deploys"(?: \([^)]*\)| in `[^`]+` section \d+)? passed\b/;
    for (const [where, text] of places)
      for (const b of blocks(text).filter((x) => /runs (?:the )?\*\*Fly Deploy\*\*/.test(x))) {
        seen += 1;
        expect([where, b.slice(0, 70), waits.test(b)]).toEqual([where, b.slice(0, 70), true]);
      }
    expect(seen).toBeGreaterThanOrEqual(7);
  });

  it('LS-C6 a destination page that shows no API version does not pass, and the owner tells the operator', () => {
    const list = steps(check1316()).map(flat);
    const read = list.find((s) => /read its API version/.test(s)) ?? '';
    const none = sentenceWith('check step 2', read, /no API version/);
    holdsAll('no API version', none, [/does not pass/, /tell the operator/]);
  });

  it("LS-C3 the stop at the default version check names the operator's next read, and the owner makes no destination until then", () => {
    for (const [where, text] of [
      ['connect-setup step 5', connectStep(5)],
      ['stripe-setup 2.2 before step 1', s22Lead()],
    ]) {
      const until = sentenceWith(where, text, /no destination until/);
      holdsAll(where, until, [/[Tt]he operator/, /\breads\b/, /nothing saved|without saving/]);
      inOrder(
        where,
        positions(text, [/(?:does not|doesn't) end in `\.acacia`/, /no destination until/]),
      );
    }
  });

  it("LS-C5 the operator's Stripe API create call: its secret is never printed or kept, rolled with the expiry now before anything is saved, and its live key is a stop settled with the owner", () => {
    for (const [where, text] of [
      ['stripe-setup "Before PR #1316 deploys"', flat(check1316())],
      ['connect-setup step 5', connectStep(5)],
    ]) {
      expect([where, /through Stripe's API|Stripe's API can set/.test(text)]).toEqual([
        where,
        true,
      ]);
      const answer = sentenceWith(where, text, /never prints or keeps/);
      holdsAll(where, answer, [
        /\banswer\b/,
        /\brolls?\b/,
        /expiry now/,
        /before anything is saved/,
        /section 7/,
      ]);
      const key = sentenceWith(where, text, /live key/);
      holdsAll(where, key, [/\bstop\b/, /settles?[^.]*owner/]);
    }
  });

  it("LS-C2 deploy-runbook section 6: the portal-session call makes no customer; the owner's start-subscription does", () => {
    const r6 = flat(section(runbook, /^## 6\. Stripe/));
    const portal = sentencesOf(r6).filter((x) => /portal-session/.test(x));
    expect(portal.length).toBeGreaterThan(0);
    for (const s of portal) expect([s, /makes none|makes no customer/.test(s)]).toEqual([s, true]);
    holdsAll('start-subscription', sentenceWith('deploy-runbook 6', r6, /start-subscription/), [
      /customer/,
      /\bowner\b/,
    ]);
  });

  /** Both owner Stripe docs, flat, blockquote markers off. */
  const bothDocs = (): Array<[string, string]> => [
    ['stripe-setup', flat(unquote(setup))],
    ['connect-setup', flat(unquote(connect))],
  ];

  it('PINS-1 (LO C1 M1 M3 M8 M10, LS C4 Y1 Y2 Y3 Y9) a version is picked or passes only in `.acacia`: another family or the latest is named only to refuse it, and no sentence upgrades a version', () => {
    const otherFamily = /`\.(?!acacia`)[a-z]+`|\d{4}-\d{2}-\d{2}\.(?!acacia\b)[a-z]+/;
    for (const [where, text] of bothDocs())
      for (const s of sentencesOf(text)) {
        const rules: Array<[string, boolean]> = [
          // Y1: another family is named only to refuse it.
          ['family', !otherFamily.test(s) || /\b400\b|refuse|[Nn]ever/.test(s)],
          // M1, M3, M8, M10, Y2, Y3: the latest version is named only to
          // refuse it, or as what Stripe offers. Fix round 2 (LS Z7): read
          // clause by clause, so "offers" elsewhere in the sentence never
          // lets a destination go in on the latest version.
          [
            'latest',
            s
              .split(/[;:,()]/)
              .every((c) => !/\blatest\b/.test(c) || /\b400\b|refuse|[Nn]ever|\boffers?\b/.test(c)),
          ],
          // Y9, M8: nothing upgrades or changes a version, except to forbid it.
          [
            'change',
            !/\bupgrad|\bchang\w*\b[^.]*\bversion\b|\bversion\b[^.]*\bchang/.test(s) ||
              /[Nn]ever|without the operator|[Cc]hange nothing/.test(s),
          ],
          // M10, Y2: a version passes only when it ends in `.acacia`.
          ['passes', !/\bpasses\b[^.]*\bversion\b/.test(s) || /`\.acacia`/.test(s)],
          // Y1: a version is picked only when it ends in `.acacia`.
          [
            'pick',
            !/\bpick\b[^.]*\bversion\b|\bversion\b[^.]*\bpick\b/.test(s) ||
              /[Nn]ever pick/.test(s) ||
              /`\.acacia`/.test(s),
          ],
        ];
        for (const [rule, ok] of rules)
          expect([where, rule, s.slice(0, 120), ok]).toEqual([where, rule, s.slice(0, 120), true]);
      }
  });

  it('PINS-2 (LO C1 M2 M4, LS C4 Y4 Y5 Y6 Y7 Y10 Y11) the check is before the deploy and before either destination; the resend, the stop, older versions, test mode destination 2, the live mode read and a network error keep their meaning', () => {
    // M2: the check comes before the deploy.
    expect(sentenceWith('check', flat(check1316()), /\*\*Fly Deploy\*\*/)).toMatch(
      /\b[Bb]efore\b[^.]*\*\*Fly Deploy\*\*/,
    );
    for (const [where, text] of [
      ['connect-setup step 5', connectStep(5)],
      ['stripe-setup 2.2 before step 1', s22Lead()],
    ]) {
      // M4: the default version check comes before either destination.
      expect([where, /before (?:making )?either destination/.test(text)]).toEqual([where, true]);
      expect([where, /\bafter\b[^.]*destinations? (?:is|are) made/.test(text)]).toEqual([
        where,
        false,
      ]);
      // Y5: the stop also holds when no version shows (Default).
      const stop = sentenceWith(where, text, /(?:does not|doesn't) end in `\.acacia`/);
      expect([where, stop]).toEqual([where, expect.stringMatching(/no version shows \(Default\)/)]);
      // Y10: the default is read in live mode for production.
      for (const s of sentencesOf(text).filter((x) => /sandbox or test mode|switch it to/.test(x)))
        expect([where, s, /switch it to live mode/.test(s)]).toEqual([where, s, true]);
    }
    // Y4: every CLI resend of an event names the new destination, never the old one.
    const resends = [...flat(setup + connect + runbook).matchAll(/`stripe events resend <[^`]*`/g)];
    expect(resends.length).toBeGreaterThan(0);
    for (const [r] of resends)
      expect([r, /--webhook-endpoint=<[^>]*\bnew\b[^>]*>/.test(r) && !/\bold\b/.test(r)]).toEqual([
        r,
        true,
      ]);
    // Y6: an older version with no family is taken, with a warning.
    const older = sentenceWith('connect step 5', connectStep(5), /older version/);
    holdsAll('older version', older, [/\btaken\b/, /warning/]);
    expect(older).not.toMatch(/refused/);
    // Y7: a destination 2 made in test mode sends only test mode events.
    for (const [where, text] of bothDocs())
      for (const s of sentencesOf(text).filter((x) => /made in test mode/.test(x)))
        expect([where, s, /made in test mode sends only test mode events/.test(s)]).toEqual([
          where,
          s,
          true,
        ]);
    // Y11: a network error means the operator restarts; no key is rolled for it.
    for (const [where, text] of bothDocs())
      for (const s of sentencesOf(text).filter((x) => /network error/.test(x)))
        expect([where, s, /operator restarts/.test(s) && !/\broll/.test(s)]).toEqual([
          where,
          s,
          true,
        ]);
  });

  it('PINS-3 (LS C4 W-after) no destination 2 lead-in ties its steps to production holding live values, even beside "whatever"', () => {
    for (const [where, lead] of leadIns())
      for (const p of [
        /production (?:holds|has|runs) live (?:values|keys?|mode)/,
        /\bafter the operator (?:confirms|checks|says)/,
      ])
        expect([where, String(p), p.test(lead)]).toEqual([where, String(p), false]);
  });

  // Fix round 2. R2-a is the seat's B-test, copied as a normal test (the
  // btest branch is never merged); it reads the doc this spec already holds.
  /** Fix step 1 of "Before PR #1316 deploys", the step that makes the replacement, flat. */
  const fixStep1 = (): string => {
    const raw = check1316();
    const at = raw.indexOf('If one does not pass');
    expect(at).toBeGreaterThan(0);
    return (
      steps(raw.slice(at))
        .map(flat)
        .find((s) => /[Mm]ake the replacement/.test(s)) ?? ''
    );
  };
  /** The clauses of a flat text: each sentence cut at its semicolons. */
  const clausesOf = (text: string): string[] => sentencesOf(text).flatMap((s) => s.split(/;\s+/));
  /** The two places where the operator makes a destination through Stripe's API. */
  const apiPaths = (): Array<[string, string]> => [
    ['stripe-setup fix step 1', fixStep1()],
    ['connect-setup step 5', connectStep(5)],
  ];

  it('R2-a (btest/LO-1321-r2 B1) every sentence of fix step 1 that sends the replacement through section 7 names its own mode or page, or section 7 names the test mode page', () => {
    const TEST_PAGE = /dashboard\.stripe\.com\/test\/webhooks/;
    /** Words that tie a step to the destination's own Stripe mode. */
    const OWN_MODE = /\b(?:its own|that|its) (?:Stripe )?mode\b/;
    const check = check1316();
    const at = check.indexOf('If one does not pass');
    expect(at).toBeGreaterThan(0);
    const replacement =
      steps(check.slice(at))
        .map(flat)
        .find((s) => /[Mm]ake the replacement/.test(s)) ?? '';
    // Fix round 1 (b): a replacement can be a test mode one.
    expect(replacement).toMatch(TEST_PAGE);
    const viaSection7 = sentencesOf(replacement).filter((s) => /\bsection 7\b/.test(s));
    expect(viaSection7.length).toBeGreaterThan(0);
    // Section 7's own steps open the live mode page and name no test mode one.
    const seven = flat(section(setup, /^## 7\. /));
    const sevenHasTestPage = TEST_PAGE.test(seven);
    for (const s of viaSection7) {
      const ownMode = TEST_PAGE.test(s) || OWN_MODE.test(s);
      expect([s.slice(0, 100), sevenHasTestPage || ownMode]).toEqual([s.slice(0, 100), true]);
    }
  });

  it("R2-b (LS C2) the roll of a destination the operator made through Stripe's API is section 7 steps 1 and 2 only, with the expiry now this once, and saves nothing", () => {
    for (const [where, text] of apiPaths()) {
      const roll = sentenceWith(where, text, /never prints or keeps/);
      holdsAll(where, roll, [
        /\bsection 7 steps 1 and 2 only\b/,
        /\bexpiry now\b[^.]*\bthis once\b/,
        /\b(?:this|that) roll saves nothing\b/,
      ]);
      // Section 7 in full goes on to save the secret and ask for a run.
      expect([where, /section 7 for its destination/.test(roll)]).toEqual([where, false]);
    }
    // The round 1 (a) rule still decides whether a secret is saved.
    expect(sentenceWith('fix step 1', fixStep1(), /signing secret goes in/)).toMatch(
      /only when production holds the old destination's secret now/,
    );
  });

  it('R2-c (LS C3 = LO C2) live switch step 6 and section 7 say which destination: the enabled one on `.acacia`, never a disabled one', () => {
    const which = [/\bthe enabled one\b/, /`\.acacia`/, /\bnever a disabled one\b/];
    const step6 = live().find((s) => /environment secret `STRIPE_WEBHOOK_SECRET`/.test(s)) ?? '';
    holdsAll('live switch step 6', step6, [/^6\. /, ...which]);
    for (const [n, heading] of [
      ['7.1', /^### 7\.1 /],
      ['7.2', /^### 7\.2 /],
    ] as const) {
      const clicks = steps(section(setup, heading))
        .map(flat)
        .filter((s) => /\bclick destination [12]\b/.test(s));
      expect([n, clicks.length]).toEqual([n, 1]);
      for (const s of clicks) holdsAll(n, s, which);
    }
  });

  it('R2-e (LO C3 = LS N2) every sentence that says a test mode destination never points at production names the one exception, fix step 1 of "Before PR #1316 deploys"', () => {
    const found: string[] = [];
    for (const [where, text] of bothDocs())
      for (const s of sentencesOf(text).filter((x) =>
        /[Tt]est[- ]mode destinations\b[^.]*\bnever(?: point)? at (?:the )?production\b/.test(x),
      )) {
        found.push(where);
        holdsAll(where, s, [/\bfix step 1\b/, /"Before PR #1316 deploys"/]);
      }
    // stripe-setup 2.2's lead and live switch step 11; connect-setup's note.
    expect(found.filter((w) => w === 'stripe-setup').length).toBeGreaterThanOrEqual(2);
    expect(found.filter((w) => w === 'connect-setup').length).toBeGreaterThanOrEqual(1);
  });

  it('R2-f (LS N4, LS N5, LO N2) the resend is a live mode call only for a live replacement; the replacement gets exactly the events section 2.2 step 5 lists; the key stop names a test key too', () => {
    const raw = check1316();
    const fix = steps(raw.slice(raw.indexOf('If one does not pass'))).map(flat);
    // LS N4: "a live mode call" is said only of a live mode resend.
    const resend = fix.find((s) => /stripe events resend/.test(s)) ?? '';
    const liveCall = sentencesOf(resend).filter((s) => /\blive mode call\b/.test(s));
    expect(liveCall.length).toBeGreaterThan(0);
    for (const s of liveCall)
      expect([s, /\b[Ff]or a live mode (?:replacement|destination)\b/.test(s)]).toEqual([s, true]);
    // LS N5: section 2.2's list, not a copy of the old destination's events.
    const made = sentenceWith('fix step 1', fixStep1(), /[Mm]ake the replacement/);
    holdsAll('fix step 1', made, [/\bexactly the events\b/, /\bsection 2\.2 step 5\b/]);
    expect(made).not.toMatch(/\bthe same events\b/);
    // LO N2: the API call's key is a stop in test mode too.
    for (const [where, text] of apiPaths()) {
      const key = sentenceWith(where, text, /\bstop the operator settles\b/);
      holdsAll(where, key, [/\blive key\b/, /\btest (?:mode )?key\b/]);
      expect([where, /^In live mode\b/.test(key)]).toEqual([where, false]);
    }
  });

  it('PINS-4 (LS Z1 Z2 Z5 Z8, LO L3 L7 L8) fix step 1 keeps its rules: whose secret is saved, which destinations save none, the mode and page of the replacement, the go-ahead, and one expiry for the roll', () => {
    const step = fixStep1();
    const clauses = clausesOf(step);
    // Z1: a secret is saved for destination 1 of the mode production holds,
    // never of either mode.
    const save = sentenceWith('fix step 1', step, /signing secret goes in/);
    expect(save).toMatch(/\bdestination 1 of the (?:Stripe )?mode production holds\b/);
    expect(save).not.toMatch(/\b(?:either|both|any|every|each) (?:Stripe )?modes?\b/);
    // Z2: a test mode destination after the live switch gets no replacement
    // and no secret.
    const after = clauses.filter((c) =>
      /\btest mode destination\b[^;]*\bafter the live switch\b/.test(c),
    );
    expect(after.length).toBeGreaterThan(0);
    for (const c of after)
      expect([c, /\bno replacement\b/.test(c) && !/\bsection 7\b|\bgoes in\b/.test(c)]).toEqual([
        c,
        true,
      ]);
    // L3: live destination 1 before the live switch: the live switch's step 6
    // saves its secret, nothing now.
    const live1 = clauses.filter((c) =>
      /\blive destination 1\b[^;]*\bbefore the live switch\b/.test(c),
    );
    expect(live1.length).toBeGreaterThan(0);
    for (const c of live1)
      expect([c, /\bstep 6\b/.test(c) && !/\bnow\b|\bsection 7\b/.test(c)]).toEqual([c, true]);
    // Z5: the owner makes the replacement in the replaced one's mode.
    const owner = clauses.find((c) => /\b[Tt]he owner makes it\b/.test(c)) ?? '';
    expect(owner).toMatch(/\bin (?:that|its own|the same) (?:Stripe )?mode\b/);
    expect(owner).not.toMatch(/\bin live mode\b/);
    // L7: a test mode replacement is made on the test mode page, not in live mode.
    const made = sentenceWith('fix step 1', step, /[Mm]ake the replacement/);
    expect(made).toMatch(/\btest mode one on <https:\/\/dashboard\.stripe\.com\/test\/webhooks>/);
    for (const m of made.matchAll(/\bin live mode\b/g))
      expect([made.slice(Math.max(0, (m.index ?? 0) - 4), m.index)]).toEqual(['not ']);
    // L8: the operator's call in live mode waits for the owner's go-ahead.
    const api = sentenceWith('fix step 1', step, /through Stripe's API/);
    expect(api).toMatch(/\bin live mode only after the owner's go-ahead\b/);
    expect(api).not.toMatch(/\bwithout\b[^.]*\bowner\b/);
    // Z8: the API answer's secret is rolled with the expiry now and no other.
    for (const [where, text] of apiPaths()) {
      const roll = sentenceWith(where, text, /never prints or keeps/);
      holdsAll(where, roll, [/\bexpiry now\b/]);
      expect([where, /\bdelayed\b|\bdays?\b|\bhours?\b|\bexpiry now,? or\b/.test(roll)]).toEqual([
        where,
        false,
      ]);
    }
  });
});
