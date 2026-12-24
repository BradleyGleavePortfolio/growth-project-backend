// Scratch of review seat LO, round 2. For the lane only, never committed to the branch.
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { appendFileSync } from 'fs';
import { DisputeWonAlertService } from '../../src/checkout/dispute-won-alert.service';
import { RefundDisputeHandlerService } from '../../src/checkout/refund-dispute-handler.service';
import { ChargeSettlementService } from '../../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../../src/connect/stripe-connect-api.service';
import { EmailService } from '../../src/email/email.service';
import { PrismaService } from '../../src/prisma.service';
import { bootstrapTestSchema } from '../utils/bootstrap-test-schema';
import { resetPublicSchema } from '../utils/reset-public-schema';
import { FakeStripe, makeCharge } from '../utils/settlement-fakes';

const DB_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
const MIN = 60_000;
const DAY = 1440;
const FEE = 1_500;
const say = (line: string) => appendFileSync('/tmp/rls-suites/lo1365r2-words.txt', `${line}\n`);

describe('LO-1365 round 2', () => {
  let prisma: PrismaService;
  let stripe: FakeStripe;
  let transfers: TransferOrchestratorService;
  let settlements: ChargeSettlementService;
  let alert: DisputeWonAlertService;
  let withMail: RefundDisputeHandlerService;
  let without: RefundDisputeHandlerService;
  let mails: Array<{ html: string; key: string; at: number }> = [];
  let clockAt = 0;
  const saved = { fetch: global.fetch, to: process.env.OWNER_ALERT_EMAIL };

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    await prisma.user.create({ data: { id: 'own', supabase_id: 'own', email: 'own@example.test', name: 'Own' } });
    await prisma.coachPackage.create({ data: { id: 'pkg', coach_id: 'own', name: 'Plan', amount_cents: 10_000 } });
    stripe = new FakeStripe();
    const ledger = new SplitLedgerService(prisma);
    transfers = new TransferOrchestratorService(prisma, stripe, ledger);
    settlements = new ChargeSettlementService(prisma, stripe, new FeePolicyService(prisma), ledger, transfers);
    const set: Record<string, string> = {
      EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_test_fake', EMAIL_FROM_ADDRESS: 'TGP <noreply@example.com>',
    };
    const email: EmailService = Reflect.construct(EmailService, [prisma, { get: (k: string) => set[k] } as ConfigService]);
    alert = new DisputeWonAlertService(prisma, email);
    const none = undefined;
    const build = (a: unknown): RefundDisputeHandlerService =>
      Reflect.construct(RefundDisputeHandlerService, [
        prisma, stripe, ledger, transfers, {}, { createNotification: async () => undefined },
        none, none, settlements, none, none, a,
      ]);
    withMail = build(alert);
    without = build(none);
  }, 180_000);
  afterAll(async () => { await prisma?.$disconnect(); });
  beforeEach(() => {
    process.env.OWNER_ALERT_EMAIL = 'owner.alerts@example.com';
    mails = [];
    clockAt = 0;
    for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    Object.assign(global, {
      fetch: async (_u: string, init: { body: string; headers: Record<string, string> }) => {
        mails.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'], at: clockAt });
        return new Response('{"id":"m"}', { status: 200 });
      },
    });
    Object.assign(stripe, { transferNetworkFailures: 0, transferRefusals: 0, failListTransfers: false, failReversals: false });
    transfers.clock = () => new Date();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(global, { fetch: saved.fetch });
    if (saved.to === undefined) delete process.env.OWNER_ALERT_EMAIL; else process.env.OWNER_ALERT_EMAIL = saved.to;
  });

  const words = (html: string) =>
    html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
  const kind = (t: string) =>
    /cannot tell/.test(t) ? 'T4' : /Still owed: (\S+)/.test(t) ? `T3 ${/Still owed: (\S+)/.exec(t)![1]}` : /goes back to the coach/.test(t) ? 'T2' : 'T1';

  async function coach(id: string, name = 'Sam Rivers') {
    await prisma.user.create({ data: { id: `co-${id}`, supabase_id: `co-${id}`, email: `co-${id}@example.test`, name } });
    await prisma.connectAccount.create({ data: { coach_user_id: `co-${id}`, stripe_account_id: `acct_${id}`, charges_enabled: true } });
  }
  async function sale(id: string, by = id) {
    await prisma.user.create({ data: { id: `c-${id}`, supabase_id: `c-${id}`, email: `c-${id}@example.test`, name: id, coach_id: `co-${by}` } });
    const purchase = await prisma.clientPurchase.create({
      data: {
        id, client_user_id: `c-${id}`, coach_user_id: `co-${by}`, package_id: 'pkg', amount_cents: 10_000,
        entitlement_active: true, idempotency_key: id, stripe_checkout_session_id: `cs_${id}`, status: 'paid', billing_type: 'one_time',
      },
    });
    await charge(purchase, id);
    return purchase;
  }
  async function charge(purchase: { id: string }, id: string) {
    const row = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: purchase.id } });
    stripe.charges.set(`ch_${id}`, makeCharge({ id: `ch_${id}`, amount: 10_000, fee: 320 }));
    await settlements.settleCharge({ purchase: row, charge_id: `ch_${id}` });
  }
  async function dispute(id: string, step: string, status: string, lines: Array<[number, number]>, h = withMail) {
    const object = {
      id: `dp_${id}`, charge: `ch_${id}`, amount: 10_000, currency: 'usd', status,
      balance_transactions: lines.map(([amount, fee], n) => ({ id: `txn_${id}_${n}`, amount, fee })),
    };
    stripe.disputes.set(object.id, object as never);
    await h.handle({ id: `evt_${id}_${step}_${status}`, type: `charge.dispute.${step}`, data: { object } });
  }
  const TOOK: Array<[number, number]> = [[-10_000, FEE]];
  const BACK: Array<[number, number]> = [[-10_000, FEE], [10_000, 0]];
  async function mine(id: string) {
    const { id: row } = await prisma.chargeDispute.findUniqueOrThrow({ where: { stripe_dispute_id: `dp_${id}` } });
    return mails.filter((m) => m.key.startsWith(`dispute-won:${row}`)).map((m) => ({ at: m.at, text: words(m.html) }));
  }
  const hours = (m: number) => `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}`;

  /** Plays the days after a win: the sweeper each 15 minutes and the daily check, on one moved clock. */
  async function play(id: string, first: number, days = 6, each?: (m: number) => void) {
    const t0 = Date.now();
    const log: string[] = [];
    let last = '';
    for (let m = 0; m <= days * DAY; m += 1) {
      const sweep = m % 15 === 7;
      const check = (m - first) % DAY === 0 && m >= first;
      if (!sweep && !check) continue;
      clockAt = m;
      const now = new Date(t0 + m * MIN);
      transfers.clock = () => now;
      stripe.nowSeconds = () => Math.floor(now.getTime() / 1000);
      each?.(m);
      if (sweep) {
        for (const t of await transfers.findDueTransfers(now)) if (t.purchase_id === id) await settlements.attemptTransferUnderLock(t);
        const [t] = await prisma.connectTransfer.findMany({ where: { purchase_id: id }, orderBy: { created_at: 'desc' }, take: 1 });
        const state = `${t.kind} ${t.status} ${t.attempts}`;
        if (state !== last) log.push(`${hours(m)} ${state}`);
        last = state;
      }
      if (check) await alert.tellOwnerOfMissed(now);
    }
    transfers.clock = () => new Date();
    stripe.nowSeconds = () => Math.floor(Date.now() / 1000);
    return log;
  }

  const FIRST: Array<[string, number]> = [['1 minute', 1], ['12 hours', 720], ['23 h 59', 1439]];
  type Act = { start: () => void; each?: (m: number) => void; want: RegExp; most: number; least: number };
  const refusal = (n: number) => () => { stripe.transferRefusals = n; };
  const anew = () => stripe.expireIdempotencyKeys();
  const kept = (m: number) => { if (m === DAY + 7) stripe.expireIdempotencyKeys(); };
  const ACTS: Record<string, Act> = {
    'refused once': { start: refusal(1), each: anew, want: /^T2$/, least: 0, most: 1 },
    'refused six times': { start: refusal(6), each: anew, want: /^T3 \$79\.80$/, least: 1.2, most: 2.4 },
    'refused, Stripe repeats that answer for a day, then takes it': { start: refusal(1), each: kept, want: /^T2$/, least: 1, most: 2.4 },
    'never answers, list unread': {
      start: () => { stripe.transferNetworkFailures = 1e9; stripe.failListTransfers = true; }, want: /^T4$/, least: 3, most: 4,
    },
    'never answers, list read': { start: () => { stripe.transferNetworkFailures = 1e9; }, want: /^T4$/, least: 3, most: 4 },
  };
  it.each(Object.keys(ACTS).flatMap((a) => FIRST.map(([f, m]) => [a, f, m] as const)))(
    'A. %s, first daily check %s after the win', async (name, f, first) => {
      const act = ACTS[name];
      const id = `a${Object.keys(ACTS).indexOf(name)}-${first}`;
      await coach(id); await sale(id); await dispute(id, 'created', 'needs_response', TOOK);
      act.start();
      await dispute(id, 'closed', 'won', BACK);
      const atWin = (await mine(id)).length;
      const log = await play(id, first, 6, act.each);
      const got = await mine(id);
      say(`A | ${name} | first check after ${f} | at the win ${atWin} | ${got.map((g) => `${kind(g.text)} at ${hours(g.at)}`).join(', ')} | ${log.join('; ')}`);
      expect(atWin).toBe(0);
      expect(got).toHaveLength(1);
      expect(kind(got[0].text)).toMatch(act.want);
      expect(got[0].at / DAY).toBeGreaterThanOrEqual(act.least);
      expect(got[0].at / DAY).toBeLessThanOrEqual(act.most + 0.001);
      if (first === 1) say(`TEXT ${id} ${got[0].text}`);
    }, 120_000);

  it('A2. an account Stripe does not know: final at once, told by the next daily check', async () => {
    await coach('nosuch'); await sale('nosuch'); await dispute('nosuch', 'created', 'needs_response', TOOK);
    stripe.createTransfer.mockImplementationOnce(async () => { throw new StripeConnectApiError("No such destination: 'acct_x'", 400, 'resource_missing', 'invalid_request_error'); });
    await dispute('nosuch', 'closed', 'won', BACK);
    expect(await mine('nosuch')).toEqual([]);
    const log = await play('nosuch', 5, 5);
    const got = await mine('nosuch');
    say(`A2 | ${got.map((g) => `${kind(g.text)} at ${hours(g.at)}`)} | ${log.join('; ')}`);
    expect(got.map((g) => kind(g.text))).toEqual(['T3 $79.80']);
  }, 60_000);

  /** All money of one sale, without ids and times. */
  async function money(id: string) {
    const swap = (o: unknown) => JSON.parse(JSON.stringify(o, (k, v) =>
      /(^id|_id|_at|idempotency_key|state_key)$/.test(k) || ['id', 'created', 'metadata', 'transfer', 'transfer_group', 'destination', 'source_transaction', 'last_error'].includes(k) ? undefined : v));
    const s = await prisma.chargeSettlement.findUniqueOrThrow({ where: { stripe_charge_id: `ch_${id}` }, include: { transfers: { orderBy: { created_at: 'asc' } }, recoveries: { orderBy: { created_at: 'asc' } }, notices: { orderBy: { created_at: 'asc' } } } });
    const by = `co-${s.coach_user_id.slice(3)}`;
    const acct = `acct_${by.slice(3)}`;
    const tr = stripe.transfers.filter((t) => t.destination === acct);
    return swap({
      s, flagged: !!s.reconcile_requested_at,
      ledger: await prisma.splitLedgerEntry.findMany({ where: { purchase_id: s.purchase_id }, orderBy: [{ kind: 'asc' }, { amount_cents: 'asc' }] }),
      disputes: await prisma.chargeDispute.findMany({ where: { purchase_id: s.purchase_id } }),
      purchase: await prisma.clientPurchase.findUnique({ where: { id: s.purchase_id }, select: { status: true, entitlement_active: true, amount_cents: true } }),
      tr, rev: stripe.reversals.filter((r) => tr.some((t) => t.id === r.transfer)),
    });
  }
  const STORIES: Record<string, (id: string, h: RefundDisputeHandlerService) => Promise<void>> = {
    'the usual win': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); await dispute(id, 'closed', 'won', BACK, h); },
    'refused once': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); stripe.transferRefusals = 1; await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 2, anew); },
    'refused for good': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); stripe.transferRefusals = 6; await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 3, anew); },
    'never answers': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); stripe.transferNetworkFailures = 1e9; await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 5); },
    'won before the money': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); await dispute(id, 'closed', 'won', TOOK, h); await play(id, 1, 2); },
    'an update without, the closing with the money': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); await dispute(id, 'updated', 'won', TOOK, h); await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 2); },
    'only held': async (id, h) => { stripe.failReversals = true; await dispute(id, 'created', 'needs_response', TOOK, h); stripe.failReversals = false; await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 2); },
    'closed first': async (id, h) => { await dispute(id, 'closed', 'won', [[-10_000, 0], [10_000, 0]], h); await dispute(id, 'created', 'needs_response', [[-10_000, 0], [10_000, 0]], h); },
    'lost, then won': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); await dispute(id, 'closed', 'lost', TOOK, h); await dispute(id, 'closed', 'won', BACK, h); await play(id, 1, 2); },
    'lost': async (id, h) => { await dispute(id, 'created', 'needs_response', TOOK, h); await dispute(id, 'closed', 'lost', TOOK, h); await play(id, 1, 2); },
  };
  it.each(Object.keys(STORIES))('B. the money rows with and without the email: %s', async (name) => {
    const n = Object.keys(STORIES).indexOf(name);
    const rows: unknown[] = [];
    let sent = 0;
    for (const [end, h] of [['on', withMail], ['off', without]] as const) {
      const id = `b${n}-${end}`;
      await coach(id); await sale(id);
      const quiet = end === 'off' ? jest.spyOn(alert, 'tellOwnerOfMissed').mockResolvedValue(undefined) : null;
      await STORIES[name](id, h);
      quiet?.mockRestore();
      Object.assign(stripe, { transferNetworkFailures: 0, transferRefusals: 0 });
      if (end === 'on') sent = mails.length;
      if (end === 'on') say(`B own | ${name} | ${(await mine(id)).map((g) => `${kind(g.text)} at ${hours(g.at)}`).join(', ') || 'none'}`);
      rows.push(await money(id));
    }
    const t = (rows[0] as { s: { transfers: Array<{ kind: string; status: string; amount_cents: number }> } }).s.transfers;
    say(`B | ${name} | emails with ${sent}, without ${mails.length - sent} | ${t.map((x) => `${x.kind} ${x.status} ${x.amount_cents}`).join('; ')}`);
    expect(rows[0]).toEqual(rows[1]);
    expect(mails.length - sent).toBe(0);
  }, 120_000);

  it('C. two months of one plan, both won, one paid back and one refused for good', async () => {
    await coach('plan'); const p = await sale('plan');
    await charge(p, 'plan2');
    for (const id of ['plan', 'plan2']) await dispute(id, 'created', 'needs_response', TOOK);
    await dispute('plan', 'closed', 'won', BACK);
    stripe.transferRefusals = 6;
    await dispute('plan2', 'closed', 'won', BACK);
    await play('plan', 1, 3, anew);
    say(`C | first ${(await mine('plan')).map((g) => kind(g.text))} | second ${(await mine('plan2')).map((g) => kind(g.text))} | at Stripe ${stripe.transfers.filter((t) => t.destination === 'acct_plan').map((t) => `${t.metadata.tgp_kind} ${t.amount} ${t.metadata.tgp_purchase_id}`).join('; ')}`);
    say(`TEXT plan2 ${(await mine('plan2'))[0]?.text}`);
    expect((await mine('plan2')).map((g) => kind(g.text))).toEqual(['T3 $100.00']);
  }, 60_000);

  it('D. a question that closed ten days ago comes back as a dispute and is won: the three days count from the win', async () => {
    await coach('inq'); await sale('inq');
    await dispute('inq', 'created', 'warning_needs_response', []);
    await dispute('inq', 'closed', 'warning_closed', []);
    await prisma.chargeDispute.update({ where: { stripe_dispute_id: 'dp_inq' }, data: { closed_at: new Date(Date.now() - 10 * DAY * MIN) } });
    await dispute('inq', 'updated', 'needs_response', TOOK);
    stripe.transferNetworkFailures = 1e9;
    await dispute('inq', 'closed', 'won', BACK);
    await play('inq', 1, 5);
    const got = await mine('inq');
    say(`D | ${got.map((g) => `${kind(g.text)} at ${hours(g.at)}`)}`);
    expect(got).toHaveLength(1);
    expect(got[0].at).toBeGreaterThanOrEqual(3 * DAY);
  }, 60_000);

  it('E. the daily check falls between "won" on the row and the money step', async () => {
    await coach('gap'); await sale('gap'); await dispute('gap', 'created', 'needs_response', TOOK);
    const real = stripe.retrieveDispute.getMockImplementation()!;
    stripe.retrieveDispute.mockImplementationOnce(async (id: string) => { await alert.tellOwnerOfMissed(new Date()); return real(id); });
    await dispute('gap', 'closed', 'won', BACK);
    await play('gap', 1, 2);
    const got = await mine('gap');
    const at = stripe.transfers.filter((t) => t.destination === 'acct_gap').map((t) => `${t.metadata.tgp_kind} ${t.amount}`);
    say(`E | ${got.map((g) => kind(g.text))} | at Stripe ${at.join('; ')}`);
    say(`TEXT gap ${got[0]?.text}`);
    expect(got.map((g) => kind(g.text))).toEqual(['T2']);
  }, 60_000);

  it('E2. the same moment, and the share was only held: nothing will ever be found at Stripe', async () => {
    await coach('gap2'); await sale('gap2');
    stripe.failReversals = true; await dispute('gap2', 'created', 'needs_response', TOOK); stripe.failReversals = false;
    const real = stripe.retrieveDispute.getMockImplementation()!;
    stripe.retrieveDispute.mockImplementationOnce(async (id: string) => { await alert.tellOwnerOfMissed(new Date()); return real(id); });
    await dispute('gap2', 'closed', 'won', BACK);
    await play('gap2', 1, 2);
    const got = await mine('gap2');
    const s = await prisma.chargeSettlement.findUniqueOrThrow({ where: { stripe_charge_id: 'ch_gap2' }, include: { transfers: true, recoveries: true } });
    say(`E2 | ${got.map((g) => kind(g.text))} | transfers ${s.transfers.map((t) => `${t.kind} ${t.status} ${t.amount_cents}`)} | holds ${s.recoveries.map((r) => `${r.status} ${r.amount_cents}`)}`);
    expect(got).toHaveLength(1);
  }, 60_000);

  it('E3. the money step fails at the closing, the daily check runs, then Stripe sends the closing again', async () => {
    await coach('gap3'); await sale('gap3'); await dispute('gap3', 'created', 'needs_response', TOOK);
    stripe.retrieveDispute.mockImplementationOnce(async () => { throw new Error('Stripe is down'); });
    let threw = '';
    await dispute('gap3', 'closed', 'won', BACK).catch((e: Error) => { threw = e.message; });
    const row = await prisma.chargeDispute.findUniqueOrThrow({ where: { stripe_dispute_id: 'dp_gap3' } });
    const flag = await prisma.chargeSettlement.findUniqueOrThrow({ where: { stripe_charge_id: 'ch_gap3' } });
    await alert.tellOwnerOfMissed(new Date());
    const first = (await mine('gap3')).map((g) => kind(g.text));
    await dispute('gap3', 'closed', 'won', BACK);
    await play('gap3', 1, 2);
    const at = stripe.transfers.filter((t) => t.destination === 'acct_gap3').map((t) => `${t.metadata.tgp_kind} ${t.amount}`);
    say(`E3 | threw ${threw} | row ${row.status} flagged ${!!flag.reconcile_requested_at} | daily check ${first} | all ${(await mine('gap3')).map((g) => kind(g.text))} | at Stripe ${at.join('; ')}`);
  }, 60_000);

  it('K. only one of two payees waits: a team sale with the head coach pending', async () => {
    await coach('head', 'Head'); await coach('team'); await sale('team');
    const s = await prisma.chargeSettlement.findUniqueOrThrow({ where: { stripe_charge_id: 'ch_team' } });
    await dispute('team', 'created', 'needs_response', TOOK);
    stripe.transferNetworkFailures = 1e9;
    await dispute('team', 'closed', 'won', BACK);
    stripe.transferNetworkFailures = 0;
    await prisma.connectTransfer.updateMany({ where: { settlement_id: s.id, status: 'pending' }, data: { status: 'succeeded' } });
    await prisma.connectTransfer.create({ data: { purchase_id: 'team', settlement_id: s.id, kind: 'head_coach_reinstate', destination_stripe_account_id: 'acct_head', destination_user_id: 'co-head', amount_cents: 500, currency: 'usd', idempotency_key: 'team-head', status: 'pending' } });
    await alert.tellOwnerOfMissed(new Date());
    expect(await mine('team')).toEqual([]);
  }, 60_000);

  it('F. Stripe gives the dispute fee back too, and a later sale had paid the hold: is a transfer larger than step 1 allows', async () => {
    await coach('fee'); await sale('fee'); await dispute('fee', 'created', 'needs_response', TOOK);
    await sale('fee-later', 'fee');
    stripe.transferNetworkFailures = 1e9;
    await dispute('fee', 'closed', 'won', [[-10_000, FEE], [10_000, -FEE]]);
    await play('fee', 1, 4);
    const [got] = await mine('fee');
    const t = await prisma.connectTransfer.findFirstOrThrow({ where: { purchase_id: 'fee', kind: 'coach_reinstate' } });
    say(`F | ${kind(got.text)} | step 1: ${/an amount of (.*?) or less/.exec(got.text)?.[1]} | the transfer: ${t.amount_cents} ${t.status}`);
    expect(t.amount_cents).toBeLessThanOrEqual(10_000);
  }, 60_000);

  it('G. a part refunded, won, refused for good', async () => {
    await coach('part'); const p = await sale('part');
    await settlements.applyAdjustments({ purchase: p, charge_id: 'ch_part', refunded_cents: 3_000 });
    await dispute('part', 'created', 'needs_response', [[-7_000, FEE]]);
    stripe.transferRefusals = 6;
    await dispute('part', 'closed', 'won', [[-7_000, FEE], [7_000, 0]]);
    await play('part', 1, 3, anew);
    const got = await mine('part');
    say(`G | ${got.map((g) => `${kind(g.text)} at ${hours(g.at)}`)}`);
    expect(got.map((g) => kind(g.text))).toEqual(['T3 $49.80']);
  }, 60_000);

  it('H. the first payout never went, nothing was taken: closed first, payout refused for good', async () => {
    await coach('first'); stripe.transferRefusals = 6; await sale('first');
    await dispute('first', 'closed', 'won', [[-10_000, 0], [10_000, 0]]);
    expect(await mine('first')).toEqual([]);
    await play('first', 1, 5, anew);
    const got = await mine('first');
    say(`H | ${got.map((g) => `${kind(g.text)} at ${hours(g.at)}`)}`);
    expect(got.map((g) => kind(g.text))).toEqual(['T3 $94.80']);
  }, 60_000);

  it('I. two machines check at one moment, five times: one email each for T3 and T4', async () => {
    for (let n = 0; n < 5; n += 1) {
      const [a, b] = [`i3-${n}`, `i4-${n}`];
      for (const id of [a, b]) { await coach(id); await sale(id); await dispute(id, 'created', 'needs_response', TOOK); }
      await dispute(a, 'closed', 'won', TOOK);
      stripe.transferNetworkFailures = 1e9;
      await dispute(b, 'closed', 'won', BACK);
      const later = new Date(Date.now() + 3 * DAY * MIN + MIN);
      await Promise.all([alert.tellOwnerOfMissed(later), alert.tellOwnerOfMissed(later), withMail.deliverPayoutNotices(`ch_${a}`)]);
      stripe.transferNetworkFailures = 0;
      expect((await mine(a)).map((g) => kind(g.text))).toEqual(['T3 $100.00']);
      expect((await mine(b)).map((g) => kind(g.text))).toEqual(['T4']);
    }
  }, 120_000);

  it('J. the four texts, whole', async () => {
    const id = 'words'; await coach(id); await sale(id);
    await dispute(id, 'closed', 'won', [[-10_000, 0], [10_000, 0]]);
    await dispute(id, 'created', 'needs_response', [[-10_000, 0], [10_000, 0]]);
    say(`TEXT words ${(await mine(id))[0].text}`);
    await coach('gone', 'Deleted user'); await sale('gone'); await dispute('gone', 'created', 'needs_response', TOOK);
    stripe.transferRefusals = 6;
    await dispute('gone', 'closed', 'won', BACK);
    await play('gone', 1, 3, anew);
    say(`TEXT gone ${(await mine('gone'))[0].text}`);
    expect((await mine('gone'))).toHaveLength(1);
  }, 60_000);
});
