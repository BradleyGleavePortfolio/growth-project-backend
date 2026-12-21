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
});
