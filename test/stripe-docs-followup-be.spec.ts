/**
 * STRIPE-DOCS-FOLLOWUP-BE (item 23, #ALM-E130): every Stripe step the owner
 * follows in docs/stripe-setup.md and docs/connect-setup.md can be followed as
 * written, and no doc puts a Stripe value on a command line. Doc pins only; no
 * product code changes. Findings from the b#1309 round 1 audits (LO, LS):
 *
 * R1  (LO C1, LS C1, LS C5) Both signing secret steps first say to use a way
 *     that copies the secret without showing it, if the page offers one, and
 *     only otherwise Reveal; both keep "nothing is recording or sharing it",
 *     "then leave the page" and "never paste" into chat, a PR or a ticket.
 * R2  (LO C2, LS C2, LO N6) Section 7 rotates one named destination at a time:
 *     destination 1 into STRIPE_WEBHOOK_SECRET through Fly Secrets Set,
 *     destination 2 into STRIPE_CONNECT_WEBHOOK_SECRET through Fly Env Sync
 *     apply with deploy_staged=true; a delayed expiry, never now; destination
 *     2's secret never in STRIPE_WEBHOOK_SECRET; stopping part way works only
 *     while Stripe still accepts the old secret.
 * R3  (LO C3, LS C3) One order for destination 2, the same in section 2.2
 *     step 8, section 3 and connect-setup step 6. The owner saves the secret
 *     first: the Connect path PR (b#1311) merges only after that, so no step
 *     may wait for that merge before the owner starts.
 * R4  (LO C4) A step that makes the live secret key, with the key type and why
 *     (from the server's own Stripe calls), and the env table row to match.
 * R5  (LO C5) No owner step holds a fly or flyctl command; connect-setup step 8
 *     names the Fly Deploy workflow the operator runs.
 * R6  (LS C4) Every Fly Env Sync apply that must take effect now says
 *     deploy_staged=true; the live switch stages Env Sync first, then runs Fly
 *     Secrets Set, so all of one mode goes live in one restart.
 * R7  (LO N1, LS N3, LO N2, LS N4) Section 3: a new Env Sync path is four lines
 *     in two files; Fly Secrets Set also rewrites its fixed values and
 *     SENTRY_DSN and restarts at once.
 * R8  (LO N5, LS N6) 5.1: Stripe CLI 1.51.0 or later; 5.2: what really ends
 *     the CLI's signing secret.
 * R9  (LO N8, LS N7, b#1309 follow-up 6) No doc puts a Stripe value on a
 *     fly or flyctl command line.
 * R10 (LO N7, LS N8) STRIPE_WEBHOOK_SECRET_NEXT stays unset in steady state, is
 *     present on production today, and clearing it waits for its path.
 *
 * Fix round 1 (FIX-1312-1; audits LO 7912424403, LS 7912571710; B1 itself is
 * test/btest-ls-1312-r1.spec.ts). R3 now pins the order that ends with Fly
 * Deploy and the 200 check (C1). R11: the screen guard before every click that
 * shows a secret, then never paste and clear the clipboard. R12: what waits for
 * the deploy. R13: the live switch starts with the publishable key's path and
 * skips what is live. R14: refunds, Stripe's last Rotate click, Now only for a
 * leak, operator-only smoke, SENTRY_DSN. R15: one source of truth (C6, C7).
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Markdown with every run of whitespace made one space, so wrapping never matters. */
const flat = (s: string) => s.replace(/\s+/g, ' ');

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

/** A start condition: a wait, a hold or an "only" before the first step. */
const START_HOLD =
  /\b(?:only when|only once|only after|otherwise|until|unless|wait(?:s|ing)?|not before|do not start|start only|once (?:the|PR|production|it)|after (?:the live switch|PR #|production))\b/i;
/** The sentences of a text, split after a full stop, a colon or a semicolon. */
const sentences = (text: string) => text.split(/(?<=[.;:])\s+/);
/** The sentences that hold the start of a text's steps. */
const holdsStart = (text: string) => sentences(text).filter((s) => START_HOLD.test(s));
/** The text of a destination 2 place before its step 1. */
function beforeStep1(text: string): string {
  const at = text.search(/\b1\. Add destination 2/);
  expect(at).toBeGreaterThan(0);
  return text.slice(0, at);
}
/** The numbered items of a Markdown text at any depth, each flattened. */
const items = (raw: string) => raw.split(/\n(?=\s*\d+\. )/).map(flat);
/** The text from a pattern's first match to the end of that sentence. */
function sentenceAt(text: string, p: RegExp): string {
  const at = text.search(p);
  expect([String(p), at >= 0]).toEqual([String(p), true]);
  const rest = text.slice(at);
  const end = rest.search(/\.(?:\s|$)/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}
const GITHUB_ENVIRONMENTS =
  'https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments';

function mdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...mdFiles(rel));
    else if (e.name.endsWith('.md')) out.push(rel);
  }
  return out;
}

describe('STRIPE-DOCS-FOLLOWUP-BE: every owner Stripe step can be followed as written', () => {
  const setup = read('docs/stripe-setup.md');
  const connect = read('docs/connect-setup.md');
  const step2 = (n: number) => steps(section(setup, /^### 2\.2 /))[n - 1] ?? '';
  const connectStep6 = () => section(connect, /^### 6\. /);

  it('R1 both signing secret steps copy without showing first, and Reveal only when the page offers no other way', () => {
    const places: Array<[string, string]> = [
      ['stripe-setup 2.2 step 7', flat(step2(7))],
      ['connect-setup step 6', flat(connectStep6())],
    ];
    for (const [where, text] of places) {
      expect([where, text]).toEqual([where, expect.stringMatching(/signing secret/)]);
      const [copyFirst, fallback, safe] = positions(text, [
        /copy (?:the|this) secret without showing it/,
        /Only when the page offers no such way/,
        /no one else can see the screen and nothing is recording or sharing it/,
      ]);
      // The copy-without-showing way comes first; Reveal is only the fallback.
      expect([where, copyFirst < fallback, fallback < safe]).toEqual([where, true, true]);
      expect([where, text.indexOf('Reveal secret') > copyFirst]).toEqual([where, true]);
      expect([where, text]).toEqual([
        where,
        expect.stringMatching(/use that and do not click \*\*Reveal secret\*\*/),
      ]);
      expect([where, text]).toEqual([where, expect.stringMatching(/then leave the page/)]);
      expect([where, text]).toEqual([
        where,
        expect.stringMatching(/Never paste [^.]*into chat, a PR, a ticket/),
      ]);
    }
  });

  it('R2 section 7 rotates one named destination at a time, each into its own value, with a delayed expiry', () => {
    const rotation = section(setup, /^## 7\. /);
    const d1 = section(setup, /^### 7\.1 /);
    const d2 = section(setup, /^### 7\.2 /);
    expect(d1.split('\n')[0]).toMatch(/Destination 1 \(Your account\).*`STRIPE_WEBHOOK_SECRET`/);
    expect(d2.split('\n')[0]).toMatch(
      /Destination 2 \(Connected accounts\).*`STRIPE_CONNECT_WEBHOOK_SECRET`/,
    );
    for (const [name, text, own] of [
      ['7.1', d1, /destination 1/],
      ['7.2', d2, /destination 2/],
    ] as const) {
      const list = steps(text);
      expect([name, list.length >= 4]).toEqual([name, true]);
      // Every step names its destination.
      for (const s of list)
        expect([name, own.test(s), s.slice(0, 60)]).toEqual([name, true, s.slice(0, 60)]);
      const f = flat(text);
      expect([name, f]).toEqual([name, expect.stringMatching(/\*\*Roll secret\*\*/)]);
      expect([name, f]).toEqual([name, expect.stringMatching(/pick a delayed expiry/)]);
      expect([name, f]).toEqual([
        name,
        expect.stringMatching(/never the choice that expires it now/),
      ]);
      // The steps do not use the NEXT slot.
      expect([name, f.includes('STRIPE_WEBHOOK_SECRET_NEXT')]).toEqual([name, false]);
    }
    const f1 = flat(d1);
    inOrder(
      '7.1',
      positions(f1, [
        /\*\*Roll secret\*\*/,
        /environment secret `STRIPE_WEBHOOK_SECRET`/,
        /run \*\*Fly Secrets Set \(operator\)\*\*/,
      ]),
    );
    const f2 = flat(d2);
    inOrder(
      '7.2',
      positions(f2, [
        /\*\*Roll secret\*\*/,
        /environment secret `STRIPE_CONNECT_WEBHOOK_SECRET`/,
        /run \*\*Fly Env Sync \(operator\)\*\*: plan, then apply with `deploy_staged=true`/,
      ]),
    );
    expect(f2).not.toMatch(/run \*\*Fly Secrets Set/);
    // Destination 2's secret never goes in STRIPE_WEBHOOK_SECRET: every sentence
    // of 7.2 that names that value says it stays destination 1's.
    const named = f2.split(/(?<=[.:])\s+/).filter((s) => s.includes('`STRIPE_WEBHOOK_SECRET`'));
    expect(named.length).toBeGreaterThan(0);
    for (const s of named) expect([s, /^Never\b|stays destination 1's/.test(s)]).toEqual([s, true]);
    // The old one-slot steps are gone, and stopping part way has its limit.
    const r = flat(rotation);
    expect(r).not.toMatch(/declare `STRIPE_WEBHOOK_SECRET_NEXT` unset, and copy both/);
    expect(r).toMatch(/only while Stripe still accepts the old secret/);
  });

  it('R3 destination 2 has one order, the same in section 2.2 step 8, section 3 and connect-setup step 6', () => {
    const places: Array<[string, string]> = [
      ['stripe-setup 2.2 step 8', flat(step2(8))],
      ['stripe-setup section 3', flat(section(setup, /^#### Destination 2 goes live/))],
      ['connect-setup step 6', flat(connectStep6())],
    ];
    for (const [where, text] of places) {
      // FIX-1312-1 (both seats' C1; LO N1): the order is pinned, not the
      // merge sentence, so it stays true once b#1311 merges. It ends with the
      // operator's Fly Deploy of main (Env Sync's restart keeps the running
      // build, and production's has no reader for the Connect secret) and the
      // 200 check in destination 2's Event deliveries.
      const at = positions(text, [
        /Add destination 2 \(Connected accounts, \*\*Snapshot\*\*\)/,
        /Save its signing secret as the `production-secrets` environment secret `STRIPE_CONNECT_WEBHOOK_SECRET`/,
        /tell the operator/,
        /The operator runs \*\*Fly Env Sync \(operator\)\*\* the same day/,
        /`deploy_staged=true`/,
        /The operator runs \*\*Fly Deploy\*\*/,
        /destination 2's \*\*Event deliveries\*\*/,
        /`200`/,
      ]);
      inOrder(where, at);
      // b#1311's gate merges its line only after the secret is saved; a step
      // that waits for that merge first would never start.
      expect([where, /Start only once the operator says/.test(text)]).toEqual([where, false]);
      // Env Sync alone does not end the 400s, and live mode sends no test event.
      expect([where, /none is lost|Until step 3|test event/i.test(text)]).toEqual([where, false]);
    }
    expect(flat(setup)).not.toMatch(/Land it before adding destination 2/);
    expect(flat(setup)).not.toMatch(/set it right after adding destination 2/);
    // FIX-1312-2 (LO B1, LO C4): B1's whole class, not one phrase. Nothing
    // before a destination 2 order's step 1, and nothing before the live
    // switch's own step 1, holds the start: PR #1313 waits for PR #1311, which
    // waits for the owner's save, so any hold there can deadlock the live
    // switch (OR-1221-V1: destination 2 goes live now, in any Stripe mode).
    const starts: Array<[string, string]> = [
      ['stripe-setup 2.2 step 8', beforeStep1(flat(step2(8)))],
      [
        'stripe-setup section 3',
        beforeStep1(flat(section(setup, /^#### Destination 2 goes live/))),
      ],
      ['connect-setup step 6', beforeStep1(flat(connectStep6()))],
      ['the live switch', flat(section(setup, /^#### The live switch/).split(/\n1\. /)[0])],
    ];
    for (const [where, text] of starts) {
      expect([where, text.length > 20]).toEqual([where, true]);
      expect([where, holdsStart(text)]).toEqual([where, []]);
    }
  });

  it('R4 a step makes the live secret key: where, shown once, straight into STRIPE_SECRET_KEY, Full access and why', () => {
    const make = section(setup, /^#### Make the live secret key/);
    const f = flat(make);
    expect(f).toContain('https://dashboard.stripe.com/apikeys');
    expect(f).toMatch(/\*\*Create secret key\*\*/);
    expect(f).toMatch(/shows the key only once/);
    expect(f).toMatch(/environment secret `STRIPE_SECRET_KEY`/);
    expect(f).toMatch(/Never paste [^.]*into chat, a PR, a ticket/);
    expect(f).toMatch(/Permissions: \*\*Full access\*\*/);
    expect(f).toMatch(
      /Not \*\*Full access \(except sensitive permissions\)\*\*[^.]*creating connected accounts/,
    );
    // Same mode, changed together.
    expect(f).toMatch(/`STRIPE_PUBLISHABLE_KEY`[^.]*both signing secrets[^.]*same mode/);
    // The reason names every Stripe resource the server calls, so a new call
    // cannot slip past the key's permissions unnamed.
    const docWord: Record<string, RegExp> = {
      account_links: /onboarding links/,
      accounts: /Express account/,
      balance: /balance/,
      balance_transactions: /balance history/,
      billing_portal: /Customer Portal sessions/,
      charges: /charges/,
      checkout: /Checkout Sessions/,
      customers: /customers/,
      disputes: /disputes/,
      ephemeral_keys: /ephemeral keys/,
      invoices: /invoices/,
      payment_intents: /payment intents/,
      payment_methods: /payment methods/,
      payouts: /payouts/,
      prices: /prices/,
      products: /products/,
      refunds: /refunds/,
      setup_intents: /setup intents/,
      subscription_items: /subscription items/,
      subscriptions: /subscriptions/,
      transfers: /transfers/,
    };
    const called = new Set<string>();
    for (const file of [
      'src/billing/stripe-api.service.ts',
      'src/connect/stripe-connect-api.service.ts',
    ]) {
      for (const m of read(file).matchAll(/(?:[`']|\$\{STRIPE_API_BASE\})\/([a-z_]+)/g)) {
        called.add(m[1]);
      }
    }
    expect(called.size).toBeGreaterThan(15);
    const unnamed = [...called].filter((r) => !docWord[r] || !docWord[r].test(f));
    expect(unnamed).toEqual([]);
    // The env table's source line points at that step.
    const row = section(setup, /^## 3\. /)
      .split('\n')
      .find((l) => l.startsWith('| `STRIPE_SECRET_KEY`')) as string;
    expect(row).toMatch(/Make the live secret key/);
    expect(row).not.toMatch(/Developers → API keys/);
  });

  it('R5 no owner step holds a fly or flyctl command; connect-setup step 8 names Fly Deploy, run by the operator', () => {
    const flyCommand = /\b(?:fly|flyctl) (?:deploy|secrets|releases|ssh|machine|apps|logs|scale)\b/;
    const owner = section(connect, /^## Owner-only Stripe Dashboard steps/);
    expect(owner).not.toMatch(flyCommand);
    expect(owner).not.toMatch(/```(?:bash|sh)\b/);
    const step8 = flat(section(connect, /^### 8\. /));
    expect(step8).toMatch(/\*\*Fly Deploy\*\*/);
    expect(step8).toMatch(/The owner runs no command here/);
    expect(setup).not.toMatch(flyCommand);
  });

  it('R6 every Fly Env Sync apply that must work now says deploy_staged=true; the live switch is one restart', () => {
    const f = flat(setup);
    expect(f).not.toMatch(/plan and apply/);
    for (const m of f.matchAll(/\bthen apply\b[^.]*/g)) {
      expect([m[0], /deploy_staged/.test(m[0])]).toEqual([m[0], true]);
    }
    const nowApply = /plan, then apply with `deploy_staged=true`/;
    expect(flat(steps(section(setup, /^## 4\. /))[6] ?? '')).toMatch(nowApply);
    expect(flat(steps(section(setup, /^## 9\. /))[0] ?? '')).toMatch(nowApply);
    expect(flat(section(setup, /^#### Destination 2 goes live/))).toMatch(nowApply);
    // The live switch: Env Sync stages first, then Fly Secrets Set restarts once.
    const live = section(setup, /^#### The live switch/);
    const list = steps(live).map(flat);
    const sync = list.findIndex((s) => /\*\*Fly Env Sync \(operator\)\*\*/.test(s));
    const set = list.findIndex((s) => /\*\*Fly Secrets Set \(operator\)\*\*/.test(s));
    expect([sync >= 0, set > sync]).toEqual([true, true]);
    expect(list[sync]).toMatch(/apply without `deploy_staged`/);
    expect(list[set]).toMatch(/restarts the machines at once/);
    expect(flat(live)).toMatch(/one restart/);
  });

  it('R7 section 3: a new Env Sync path is four lines in two files; Fly Secrets Set rewrites its fixed values and restarts', () => {
    const howTo = flat(section(setup, /^### Setting production values/));
    expect(howTo).not.toMatch(/two-line change/);
    expect(howTo).toMatch(/four lines in two files/);
    expect(howTo).toMatch(/its `secrets` line and its `gates` line/);
    expect(howTo).toMatch(
      /one source line in each of the two source blocks of `\.github\/workflows\/fly-env-sync\.yml`/,
    );
    expect(howTo).toMatch(/restarts the machines at once/);
    // Every name the Fly Secrets Set run writes is named in section 3.
    const wf = read('.github/workflows/fly-secrets-set.yml');
    const call = wf.slice(wf.indexOf('flyctl secrets set -a'));
    const written = [...call.slice(0, call.indexOf('\n\n')).matchAll(/^\s+([A-Z_]+)=/gm)].map(
      (m) => m[1],
    );
    expect(written).toEqual(
      expect.arrayContaining(['CORS_ORIGINS', 'SENTRY_DSN', 'STRIPE_SECRET_KEY']),
    );
    expect(written.filter((n) => !howTo.includes(`\`${n}\``))).toEqual([]);
  });

  it('R8 5.1 names the Stripe CLI version; 5.2 says what really ends the CLI signing secret', () => {
    expect(flat(section(setup, /^### 5\.1 /))).toMatch(/Stripe CLI 1\.51\.0 or later/);
    const local = flat(section(setup, /^### 5\.2 /));
    expect(local).not.toMatch(/stops working when the CLI stops/);
    expect(local).toMatch(/does not change when `stripe listen` restarts/);
    expect(local).toMatch(/only while it runs/);
  });

  it('R9 no doc puts a Stripe value on a production fly or flyctl command line', () => {
    // Each fly or flyctl secrets command, its backslash-continued lines joined,
    // must name no STRIPE_ value unless it targets the placeholder staging app
    // (test-mode skeletons; this repo defines no staging app and no house path
    // for one). A live key, quoted on any line, is refused everywhere.
    const bad: string[] = [];
    for (const file of mdFiles('docs')) {
      const lines = read(file).split('\n');
      lines.forEach((line, i) => {
        if (/STRIPE_\w+="?(?:sk|rk|pk)_live_/.test(line)) bad.push(`${file}:${i + 1} (live key)`);
        if (!/\b(?:fly|flyctl) secrets (?:set|unset)\b/.test(line)) return;
        let command = line;
        for (let j = i; /\\\s*`?$/.test(lines[j]) && j + 1 < lines.length; j++) {
          command += `\n${lines[j + 1]}`;
        }
        if (/STRIPE_/.test(command) && !/-a <staging-app>/.test(command)) {
          bad.push(`${file}:${i + 1}`);
        }
      });
    }
    expect(bad).toEqual([]);
    const liveSwitch = flat(section(read('docs/deploy-runbook.md'), /^## 6\. Stripe/));
    expect(liveSwitch).not.toMatch(/Set `STRIPE_\*` Fly secrets/);
    expect(liveSwitch).toMatch(/\*\*Fly Secrets Set \(operator\)\*\*/);
    const rotation = read('docs/runbooks/secrets-rotation.md');
    expect(flat(section(rotation, /^### STRIPE_SECRET_KEY/))).toMatch(
      /\*\*Fly Secrets Set \(operator\)\*\*/,
    );
    expect(flat(section(rotation, /^### STRIPE_WEBHOOK_SECRET/))).toMatch(
      /`docs\/stripe-setup\.md` section 7/,
    );
    expect(flat(read('docs/runbooks/incident-secrets-leak.md'))).toMatch(
      /\*\*Fly Secrets Set \(operator\)\*\*/,
    );
  });

  it('R10 STRIPE_WEBHOOK_SECRET_NEXT stays unset in steady state, is on production today, and its clearing is pending', () => {
    const next = flat(section(setup, /^### 7\.4 /));
    expect(next).toMatch(/`STRIPE_WEBHOOK_SECRET_NEXT`/);
    expect(next).toMatch(/in steady state it stays unset/);
    expect(next).toMatch(/Production holds it today \(the Fly names list of 2026-11-05/);
    expect(next).toMatch(/Clearing it waits for its house path[^.]*pending/);
  });

  // ---- Fix round 1 (FIX-1312-1) ----
  const rotation = read('docs/runbooks/secrets-rotation.md');
  const rotateKey = () => flat(section(rotation, /^### STRIPE_SECRET_KEY/));
  const leakKey = () => {
    const doc = read('docs/runbooks/incident-secrets-leak.md');
    const start = doc.indexOf('**Stripe key compromised:**');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = doc.indexOf('\n**', start + 1);
    return flat(doc.slice(start, next === -1 ? undefined : next));
  };
  const makeKey = () => flat(section(setup, /^#### Make the live secret key/));
  const liveSteps = () => steps(section(setup, /^#### The live switch/)).map(flat);
  const GUARD = [
    /no one else (?:can see|sees|seeing) the screen/,
    /nothing (?:is )?recording or sharing it/,
    /remote session/,
  ];
  /** Every half of the screen guard comes before the click that shows a secret. */
  function guardFirst(where: string, text: string, shows: RegExp): void {
    const at = positions(text, [...GUARD, shows]);
    const click = at[at.length - 1];
    expect([where, at.slice(0, -1).every((g) => g < click)]).toEqual([where, true]);
  }

  it('R11 every step that shows a Stripe secret puts the screen guard before its click, then never paste and clear the clipboard', () => {
    guardFirst('Make the live secret key', makeKey(), /\*\*Create secret key\*\*/);
    guardFirst('secrets-rotation STRIPE_SECRET_KEY', rotateKey(), /\*\*Rotate key\*\*/);
    guardFirst('incident Stripe key compromised', leakKey(), /\*\*Rotate key\*\*/);
    guardFirst('7.1', flat(section(setup, /^### 7\.1 /)), /\*\*Roll secret\*\*/);
    guardFirst('7.2', flat(section(setup, /^### 7\.2 /)), /\*\*Roll secret\*\*/);
    // The live key is made in live mode, never in a sandbox (LS o1).
    inOrder(
      'live mode first',
      positions(makeKey(), [/switch it to live mode/, /\*\*Create secret key\*\*/]),
    );
    // After the save: the value leaves the clipboard (LO N3), and every line
    // that names chat says never (LO mLO6, LO N4).
    for (const [where, text, saved] of [
      ['Make the live secret key', makeKey(), /environment secret `STRIPE_SECRET_KEY`/],
      ['secrets-rotation', rotateKey(), /environment secret `STRIPE_SECRET_KEY`/],
      ['incident', leakKey(), /environment secret `STRIPE_SECRET_KEY`/],
      ['stripe-setup 2.2 step 7', flat(step2(7)), /Copy the value straight into/],
      ['connect-setup step 6', flat(connectStep6()), /Copy the value straight into/],
    ] as const) {
      inOrder(where, positions(text, [saved, /clipboard/]));
      expect([where, text]).toEqual([
        where,
        expect.stringMatching(/Never paste [^.]*\bchat\b[^.]*\bemail\b[^.]*\bdocument\b/),
      ]);
      for (const s of text.split(/(?<=[.:])\s+/).filter((x) => /\bchat\b/.test(x)))
        expect([where, s, /\bNever\b/.test(s)]).toEqual([where, s, true]);
    }
    expect(leakKey()).toMatch(/`production-secrets`/);
    expect(leakKey()).toContain('/settings/environments');
    // A signing secret goes to the environment, never a repository secret (LS o2).
    for (const [where, text] of [
      ['stripe-setup 2.2 step 7', flat(step2(7))],
      ['connect-setup step 6', flat(connectStep6())],
    ]) {
      expect([where, /repository secret|secrets\/actions/i.test(text)]).toEqual([where, false]);
      expect([where, text]).toEqual([where, expect.stringMatching(/`production-secrets`/)]);
    }
    expect(flat(step2(7))).toMatch(/Copy the value straight into[^.]*`production-secrets`/);
  });

  it('R12 until the deploy nothing claims the 400s are over; the live switch and deploy-runbook end with Fly Deploy and the 200 checks', () => {
    const goesLive = flat(section(setup, /^#### Destination 2 goes live/));
    // What happens meanwhile (LO C1, LS N4): no money stops, alerts wait, a
    // missed event is resent by hand, and who does it.
    expect(goesLive).toMatch(/[Nn]o money stops/);
    expect(goesLive).toMatch(/payout[^.]*alerts?/);
    expect(goesLive).toMatch(/operator resends[^.]*\*\*Resend\*\*/);
    expect(flat(steps(section(setup, /^## 9\. /))[1] ?? '')).toMatch(/\*\*Resend\*\*/);
    const live = liveSteps();
    const set = live.findIndex((s) => /runs \*\*Fly Secrets Set \(operator\)\*\*/.test(s));
    const deploy = live.findIndex((s) => /runs \*\*Fly Deploy\*\*/.test(s));
    const check = live.findIndex((s) => /\*\*Event deliveries\*\*[^.]*`200`/.test(s));
    expect([set >= 0 && deploy > set && check > deploy, check]).toEqual([true, live.length - 1]);
    expect(live[check]).toMatch(/both/);
    expect(flat(section(setup, /^#### The live switch/))).not.toMatch(
      /both signing secrets go live in one restart/,
    );
    const runbook6 = flat(section(read('docs/deploy-runbook.md'), /^## 6\. Stripe/));
    expect(runbook6).not.toMatch(/no separate deploy is needed/);
    inOrder(
      'deploy-runbook 6',
      positions(runbook6, [/\*\*Fly Secrets Set \(operator\)\*\*/, /\*\*Fly Deploy\*\*/, /`200`/]),
    );
  });

  it('R13 the live switch starts with the publishable key path, checks the price line and SENTRY_DSN, and skips what is already live', () => {
    const live = liveSteps();
    // First step, before anything is saved: wait for the publishable key's path
    // (LO C2, LS C2, mLO2, o3).
    expect(live[0]).toMatch(/`STRIPE_PUBLISHABLE_KEY`/);
    expect(live[0]).toMatch(/Do not start until the operator says[^.]*merged/);
    const firstSave = live.findIndex((s) =>
      /environment secret|Make the live secret key|Add destination|adds live destination/.test(s),
    );
    const preflight = live.findIndex(
      (s) => /`STRIPE_PRICE_ID_FITNESS`[^.]*mode/.test(s) && /`SENTRY_DSN`/.test(s),
    );
    expect([firstSave > 0, preflight > 0, preflight < firstSave]).toEqual([true, true, true]);
    // Its coming path is Fly Secrets Set from production-secrets, with a mode
    // check, in the same run as the secret key; not an Env Sync line (LS N8).
    const row = section(setup, /^### Setting production values/)
      .split('\n')
      .find((l) => l.startsWith('| `STRIPE_PUBLISHABLE_KEY`')) as string;
    expect(row).toMatch(/\*\*Fly Secrets Set \(operator\)\*\*[^|]*mode check/);
    expect(row).not.toMatch(/Env Sync/);
    expect(live[0]).toMatch(/Fly Secrets Set \(operator\)[^.]*`production-secrets`[^.]*mode check/);
    expect(live.join(' ')).not.toMatch(/Env Sync[^.]*`STRIPE_PUBLISHABLE_KEY`/);
    // 2.2 step 8 keeps both keys in one mode (mLO5); 7.2 keeps destination 2's
    // secret out of destination 1's name (mLO3).
    const s22 = flat(section(setup, /^### 2\.2 /));
    expect(s22).toMatch(/same Stripe mode[^.]*`STRIPE_SECRET_KEY`[^.]*`STRIPE_PUBLISHABLE_KEY`/);
    const s72 = flat(section(setup, /^### 7\.2 /));
    expect(s72).toMatch(/Never into `STRIPE_WEBHOOK_SECRET`: that value stays destination 1's/);
    expect(s72).not.toMatch(/(?:put|save|paste)[^.]*destination 2[^.]*`STRIPE_WEBHOOK_SECRET`/);
    // Production's mode is told by links, and what is done is skipped, never
    // doubled (LS C3, LO N2, LS N5).
    const intro = flat(section(setup, /^#### The live switch/).split(/\n1\. /)[0]);
    expect(intro).toContain('https://dashboard.stripe.com/apikeys');
    expect(intro).toContain('https://dashboard.stripe.com/webhooks');
    expect(intro).toMatch(/request logs/);
    expect(intro).toMatch(/[Ss]kip[^.]*already done[^.]*never[^.]*twice/);
    const d2 = live.find((s) => /Destination 2 goes live/.test(s)) as string;
    expect(d2).toMatch(/already/);
    expect(d2).toMatch(/[Ss]kip|Unless/);
    // The hard-coded price is named, never repeated.
    const wf = read('.github/workflows/fly-secrets-set.yml');
    const price = (wf.match(/STRIPE_PRICE_ID_FITNESS=([A-Za-z0-9_]+)/) as RegExpMatchArray)[1];
    expect(price.length).toBeGreaterThan(10);
    expect([setup.includes(price), connect.includes(price)]).toEqual([false, false]);
  });

  it('R14 refunds are written; each rotate step ends with the last Rotate click; Now only for a leak; operator-only smoke; SENTRY_DSN', () => {
    expect(makeKey()).toMatch(/refunds \((?:create|write)/);
    const lost = flat(
      steps(section(setup, /^#### Make the live secret key/)).find((s) => /lost/.test(s)) ?? '',
    );
    for (const [where, text] of [
      ['Make the live secret key, key lost', lost],
      ['secrets-rotation', rotateKey()],
      ['incident', leakKey()],
    ]) {
      inOrder(
        where,
        positions(text, [
          /\*\*Rotate key\*\*/,
          /\*\*Rotate API key\*\*/,
          /\*\*Add a note\*\*/,
          /click \*\*Rotate\*\*/,
          /leave the page/,
        ]),
      );
    }
    // A routine rotation never picks Now (LO mLO1); section 7 and the incident
    // runbook agree that a leak is the one case for now (LS N3).
    expect(rotateKey()).toMatch(/never \*\*Now\*\*/);
    expect(flat(section(setup, /^## 7\. /))).toMatch(/one case[^.]*\bnow\b[^.]*leak/);
    expect(leakKey()).toMatch(/`docs\/stripe-setup\.md` section 7[^.]*\bnow\b/);
    // The smoke uses API calls and a terminal: operator only (LO N6).
    expect(connect).toMatch(/^## End-to-end smoke \(operator only/m);
    // SENTRY_DSN goes through the environment and Fly Secrets Set (LS N2).
    const sentry = flat(section(rotation, /^### SENTRY_DSN/));
    expect(sentry).not.toMatch(/flyctl/);
    expect(sentry).toMatch(/`production-secrets`/);
    expect(sentry).toMatch(/\*\*Fly Secrets Set \(operator\)\*\*/);
  });

  it('R15 one source of truth: README, deploy readiness and deploy-runbook point at section 3; same-name repository secrets are deleted', () => {
    // C7: after the environment secret is saved, delete a same-name repository secret.
    const howTo = flat(section(setup, /^### Setting production values/));
    inOrder(
      'repository secrets',
      positions(howTo, [
        /\*\*Add environment secret\*\*/,
        /settings\/secrets\/actions/,
        /\*\*Repository secrets\*\*[^.]*`STRIPE_`/,
        /delete/,
      ]),
    );
    const pointer = /`?docs\/stripe-setup\.md`? section 3/;
    // C6: the README fill-in rows.
    const fill = section(read('README.md'), /^## Operator Fill-Ins Required/).split('\n');
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) {
      const r = fill.find((l) => l.startsWith(`| \`${name}\` |`)) as string;
      expect([name, pointer.test(r), /production-secrets/.test(r)]).toEqual([name, true, true]);
      expect([name, /restricted key|Developers →|Fly secret \(app/.test(r)]).toEqual([name, false]);
    }
    // deploy-readiness KEY GAPS: never run a Stripe line.
    const keyGaps = read('docs/runbooks/deploy-readiness.md')
      .split('\n')
      .find((l) => l.includes('**KEY GAPS N**')) as string;
    expect(keyGaps).toMatch(pointer);
    expect(keyGaps).toMatch(/production-secrets/);
    // deploy-runbook: the env matrix row and 7b.
    const runbook = read('docs/deploy-runbook.md');
    const row = runbook
      .split('\n')
      .find((l) => l.startsWith('| `STRIPE_WEBHOOK_SECRET`')) as string;
    expect(row).toMatch(pointer);
    expect(row).not.toMatch(/Developers → Webhooks/);
    // 7b's own text; 7b.1 is the Apple workflow.
    const b7 = flat(section(runbook, /^## 7b\. /).split(/^### 7b\.1 /m)[0]);
    expect(b7).not.toMatch(/Add three Actions secrets|GitHub Actions secret of the same name/);
    expect(b7).toMatch(pointer);
    expect(b7).toMatch(/`production-secrets` environment secret/);
  });

  // ---- Fix round 2 (FIX-1312-2; audits LO 7915058853, LS 7914966235; ruling OR-1221-V1) ----
  /** Each destination 2 order: its raw text from step 1 to its end. */
  const orders = (): Array<[string, string]> => {
    const from = (raw: string) => raw.slice(raw.search(/\n\s*1\. Add destination 2/));
    return [
      ['stripe-setup 2.2 step 8', from(step2(8))],
      ['stripe-setup section 3', from(section(setup, /^#### Destination 2 goes live/))],
      ['connect-setup step 6', from(connectStep6())],
    ];
  };

  it('R16 each destination 2 step means what it says: Fly Deploy of main, skipped only for PR #1300, 200 alone, never into STRIPE_WEBHOOK_SECRET', () => {
    const deploySteps: Array<[string, string]> = orders().map(([where, raw]) => [
      where,
      items(raw).find((s) => /runs \*\*Fly Deploy\*\*/.test(s)) ?? '',
    ]);
    deploySteps.push([
      'the live switch',
      liveSteps().find((s) => /runs \*\*Fly Deploy\*\*/.test(s)) ?? '',
    ]);
    for (const [where, s] of deploySteps) {
      // LS C4 U2: the main head, never the build production already runs.
      expect([where, s]).toEqual([
        where,
        expect.stringMatching(/runs \*\*Fly Deploy\*\* for the `main` head/),
      ]);
      // LO mR3c: the one reason to skip the deploy is that production already
      // runs main from PR #1300 on.
      for (const c of sentences(s).filter((x) =>
        /\b(?:skip|unless|only when|optional|if)\b/i.test(x),
      ))
        expect([where, c, /`main` from PR #1300 on/.test(c)]).toEqual([where, c, true]);
    }
    for (const [where, raw] of orders()) {
      const f = flat(raw);
      // LS C4 U6: the check is 200, and no other status is fine.
      const check = sentenceAt(f, /destination 2's \*\*Event deliveries\*\*/);
      expect([where, check]).toEqual([where, expect.stringMatching(/`200`/)]);
      expect([
        where,
        check.replace(/`200`/g, ''),
        /\b[1-5]\d\d\b|either/.test(check.replace(/`200`/g, '')),
      ]).toEqual([where, check.replace(/`200`/g, ''), false]);
      // LS C4 U1: no step of the order puts destination 2's secret in
      // STRIPE_WEBHOOK_SECRET (the PR's own headline trap).
      const order = raw
        .split(/\n(?=\s*\d+\. )/)
        .filter((x) => /^\s*\d+\. /.test(x))
        .slice(0, 5)
        .map((x) => flat(x.split(/\n\s*\n/)[0]))
        .join(' ');
      expect([where, order]).toEqual([where, expect.stringMatching(/^ ?1\. Add destination 2/)]);
      for (const s of sentences(order).filter((x) => x.includes('`STRIPE_WEBHOOK_SECRET`')))
        expect([where, s, /^Never\b|stays destination 1's/.test(s)]).toEqual([where, s, true]);
    }
  });

  it('R17 the Reveal fallback: guard and the GitHub form before the click, a seen value is a leak, clipboard history too', () => {
    for (const [where, text] of [
      ['stripe-setup 2.2 step 7', flat(step2(7))],
      ['connect-setup step 6', flat(connectStep6())],
    ]) {
      const fallback = text.slice(text.search(/Only when the page offers no such way/));
      // LO C1, mR2a, mR2b: every half of the guard, remote session included,
      // and the open GitHub form come before "click it".
      guardFirst(where, fallback, /\bclick it\b/);
      inOrder(
        where,
        positions(fallback, [/\*\*Add environment secret\*\*|the pencil/, /\bclick it\b/]),
      );
      inOrder(where, positions(text, [/\bclick it\b/, /treat it as leaked/]));
    }
    // A value anyone else may have seen is a leak, in every step that shows a
    // live key or signing secret (LO C1).
    for (const [where, text, shows] of [
      ['stripe-setup 2.2 step 7', flat(step2(7)), /\bclick it\b/],
      ['connect-setup step 6', flat(connectStep6()), /\bclick it\b/],
      ['Make the live secret key', makeKey(), /click \*\*Create key\*\*/],
      ['secrets-rotation', rotateKey(), /\*\*Rotate key\*\*/],
    ] as const) {
      const seen = sentenceAt(text, /treat it as leaked/);
      expect([where, text.search(shows) < text.search(/treat it as leaked/)]).toEqual([
        where,
        true,
      ]);
      expect([where, /seen/.test(text.slice(text.search(shows)))]).toEqual([where, true]);
      expect([where, seen]).toEqual([where, expect.stringMatching(/incident-secrets-leak\.md/)]);
    }
    // LS N3: copying a word clears only the current item; clipboard history
    // and a synced clipboard are named wherever the clipboard is.
    for (const [where, text] of [
      ['stripe-setup 2.2 step 7', flat(step2(7))],
      ['connect-setup step 6', flat(connectStep6())],
      ['Make the live secret key', makeKey()],
      ['secrets-rotation', rotateKey()],
      ['incident', leakKey()],
    ]) {
      expect([where, text]).toEqual([where, expect.stringMatching(/clipboard history/)]);
    }
    for (const text of [flat(step2(7)), flat(connectStep6())]) {
      expect(text).toMatch(/synced/);
      expect(text).toMatch(/\*\*Clear\*\*/);
    }
  });

  it('R18 destination 2 goes live now, whatever mode production holds, and says why that is safe', () => {
    const goesLive = flat(section(setup, /^#### Destination 2 goes live/));
    const lead = beforeStep1(goesLive);
    // LO B1 (OR-1221-V1): a plain "now", and one reason from the code check.
    expect(lead).toMatch(/\bnow\b[^.]*whatever (?:Stripe )?mode production holds/);
    expect(lead).toMatch(/safe[^.]*checks no Stripe mode/);
    expect(lead).toMatch(/no coach, client or package record/);
    expect(lead).not.toMatch(/live switch does steps 1 and 2/);
    // The same-mode lists say the one exception, in both places (LO B1).
    for (const [where, text] of [
      ['stripe-setup 2.2 step 8', flat(step2(8))],
      ['connect-setup step 6', flat(connectStep6())],
    ]) {
      const after = text.slice(text.search(/same Stripe mode/));
      expect([where, after.length < text.length]).toEqual([where, true]);
      expect([where, after]).toEqual([
        where,
        expect.stringMatching(
          /[Oo]ne exception[^.]*`STRIPE_CONNECT_WEBHOOK_SECRET`[^.]*before the live switch/,
        ),
      ]);
    }
    // LS N1: where PR #1311 merges, and what the last check shows while no
    // coach has a live Stripe account.
    expect(goesLive).toMatch(/PR #1311[^.]*before the live switch/);
    const live = liveSteps();
    expect(live[live.length - 1]).toMatch(/first live event[^.]*coach/);
  });

  it('R19 the live switch never leaves the owner stuck or Connect silently off', () => {
    const live = liveSteps();
    const set = live.findIndex((s) => /runs \*\*Fly Secrets Set \(operator\)\*\*/.test(s));
    const sync = live.findIndex((s) => /\*\*Fly Env Sync \(operator\)\*\*/.test(s));
    // LO C2: a refused key writes nothing; the owner saves it again; the
    // deploy waits for a passing run.
    expect(live[set]).toMatch(/error[^.]*names? a key/);
    expect(live[set]).toMatch(/nothing was written/);
    expect(live[set]).toMatch(/saves that key again/);
    expect(live[set]).toMatch(/[Ss]tep \d+ waits/);
    // Its Env Sync line is PR #1311's, merged before step 1's wait passes.
    expect(live[sync]).toMatch(/PR #1311[^.]*merged/);
    // LO C2: the last check reads the boot log, because a refused key turns
    // Connect off while both destinations still show 200.
    const last = live[live.length - 1];
    expect(last).toMatch(/Stripe Connect platform check passed/);
    expect(last).toMatch(/Connect routes disabled/);
    expect(last).toMatch(/connect-setup\.md`? step 8/);
    // LO C2, mLS-a: both keys from the same Stripe account and mode, and the
    // key pasted alone (LO N1).
    const pub = live.find((s) => /environment secret `STRIPE_PUBLISHABLE_KEY`/.test(s)) as string;
    expect(pub).toMatch(/same Stripe account/);
    expect(pub).toMatch(/no space[^.]*before or after/);
    const make = steps(section(setup, /^#### Make the live secret key/)).map(flat);
    expect(make.find((s) => /\*\*Publishable key\*\*/.test(s))).toMatch(/same Stripe account/);
    expect(makeKey()).toMatch(/no space[^.]*before or after/);
    // LS C3: before Fly Secrets Set, the key is the Full access one, not a
    // restricted key, and not limited by Stripe for 180 days.
    const keyStep = live.findIndex((s) => /Make the live secret key/.test(s));
    expect([keyStep >= 0, keyStep < set]).toEqual([true, true]);
    for (const p of [/\*\*Full access\*\*/, /restricted/, /\*\*Restore access\*\*/, /180 days/])
      expect([String(p), p.test(live[keyStep])]).toEqual([String(p), true]);
    // LO N5, mKey-a: the key is for the owner's own integration, never the
    // choice that gives an AI agent access; the review shows Full access.
    const use = make.find((s) => /how you'll use this key/.test(s)) as string;
    expect(use).toMatch(/building your own integration/);
    for (const s of sentences(makeKey()).filter((x) => /AI agent/.test(x)))
      expect([s, /\bnever\b|\bnot\b/i.test(s)]).toEqual([s, true]);
    expect(makeKey()).toMatch(/\*\*Name and review your key\*\*[^.]*\*\*Full access\*\*/);
  });

  it('R20 before the switch the operator rules on Stripe ids saved in test mode; test-mode destinations leave production', () => {
    const live = liveSteps();
    const set = live.findIndex((s) => /runs \*\*Fly Secrets Set \(operator\)\*\*/.test(s));
    // LO C3, LS C5: saved ids are reused with no mode check and answer 404 in
    // live mode, so the operator lists them and rules before the switch.
    const ids = live.findIndex((s) => /saved while production held test values/.test(s));
    expect([ids >= 0, ids < set]).toEqual([true, true]);
    for (const p of [
      /The operator/,
      /`src\/checkout\/checkout\.service\.ts`/,
      /`src\/connect\/connect\.service\.ts`/,
      /404/,
      /ruling/,
      /`STRIPE_WEBHOOK_SECRET_NEXT`[^.]*name/,
    ])
      expect([String(p), p.test(live[ids])]).toEqual([String(p), true]);
    // The owner disables, by links and clicks, any test-mode destination that
    // still points at production.
    const off = live.find((s) => /test mode/.test(s) && /production address/.test(s)) as string;
    expect(off).toMatch(/[Tt]he owner/);
    expect(off).toContain('https://dashboard.stripe.com/test/webhooks');
    expect(off).toMatch(/[Dd]isable/);
    // LS C5, LO N4: deploy-runbook 6 keeps the live switch's order: the PR
    // #1313 wait, the checks, the test-mode ids, the switch, then live-mode
    // customers.
    const runbook6 = flat(section(read('docs/deploy-runbook.md'), /^## 6\. Stripe/));
    inOrder(
      'deploy-runbook 6',
      positions(runbook6, [
        /PR #1313/,
        /`SENTRY_DSN`/,
        /Stripe ids[^.]*test values/,
        /\*\*Fly Secrets Set \(operator\)\*\*/,
        /Customer in live mode/,
      ]),
    );
  });

  it('R21 README has no second owner Connect procedure and no old NEXT rotation', () => {
    const readme = read('README.md');
    const connectSetup = flat(section(readme, /^## Stripe Connect setup/));
    // LS C1: a pointer to the two docs, no command, no addresses to set, no
    // Connect events on destination 1.
    expect(connectSetup).toContain('docs/connect-setup.md');
    expect(connectSetup).toContain('docs/stripe-setup.md');
    expect(connectSetup).not.toMatch(/\bfly(?:ctl)? secrets\b/);
    expect(connectSetup).not.toMatch(/STRIPE_CONNECT_(?:REFRESH|RETURN)_URL=/);
    expect(connectSetup).not.toMatch(/existing Stripe webhook endpoint/);
    const row = (name: string) =>
      readme.split('\n').find((l) => l.startsWith(`| \`${name}\` |`)) as string;
    const next = row('STRIPE_WEBHOOK_SECRET_NEXT');
    expect(next).not.toMatch(/promote/i);
    expect(next).toMatch(/[Ll]eave (?:it )?unset/);
    expect(next).toMatch(/section 7/);
    for (const name of ['STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'])
      expect([name, /[Ll]eave (?:it )?unset/.test(row(name))]).toEqual([name, true]);
  });

  it('R22 copy before the note, no condition before the guard, links in each step, Delivered', () => {
    // LS C4 U3: the new key is copied and saved before Stripe's last clicks.
    const lost = flat(
      steps(section(setup, /^#### Make the live secret key/)).find((s) => /lost/.test(s)) ?? '',
    );
    for (const [where, text, copy] of [
      ['secrets-rotation', rotateKey(), /copy it/],
      ['incident', leakKey(), /copy it/],
      ['Make the live secret key, key lost', lost, /Save the new key/],
    ] as const) {
      inOrder(where, positions(text, [/\*\*Rotate API key\*\*/, copy, /\*\*Add a note\*\*/]));
    }
    // LS C4 U4: the guard step starts with no condition before the guard.
    const first = flat(steps(section(setup, /^#### Make the live secret key/))[0] ?? '');
    const beforeGuard = first.slice(0, first.search(GUARD[0]));
    expect([beforeGuard, /\b(?:step|once|after|until|when)\b/i.test(beforeGuard)]).toEqual([
      beforeGuard,
      false,
    ]);
    // LO N3, LS N4: every step that names a production-secrets environment
    // secret links the GitHub page.
    const make = steps(section(setup, /^#### Make the live secret key/)).map(flat);
    for (const s of [...make, ...liveSteps()].filter((x) =>
      /`production-secrets` environment secret/.test(x),
    ))
      expect([s.slice(0, 60), s.includes(GITHUB_ENVIRONMENTS)]).toEqual([s.slice(0, 60), true]);
    // LS N5: the owner can look up the hard-coded price's mode by link.
    const live = liveSteps();
    const preflight = live.find((s) => /`STRIPE_PRICE_ID_FITNESS`[^.]*mode/.test(s)) as string;
    expect(preflight).toMatch(/https:\/\/dashboard\.stripe\.com\//);
    // LO N2: the Event deliveries list shows Delivered; the 200 is on the event.
    const checks: Array<[string, string]> = orders().map(([where, raw]) => [
      where,
      sentenceAt(flat(raw), /destination 2's \*\*Event deliveries\*\*/),
    ]);
    // The sentence that names the list, not the whole step: a later
    // sentence may say Delivered for another reason.
    const listSentence = (text: string) => sentenceAt(text, /Event deliveries\*\*/);
    checks.push(['the live switch', listSentence(live[live.length - 1])]);
    checks.push(['7.1', listSentence(flat(steps(section(setup, /^### 7\.1 /))[4] ?? ''))]);
    checks.push(['7.2', listSentence(flat(steps(section(setup, /^### 7\.2 /))[4] ?? ''))]);
    for (const [where, text] of checks)
      expect([where, /Delivered/.test(text)]).toEqual([where, true]);
  });
});
