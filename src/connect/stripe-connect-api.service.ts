import { Injectable, Logger } from '@nestjs/common';

// Thin REST client for the Stripe Connect endpoints used by Phase 1:
//   - POST   /v1/accounts                       (create Express account)
//   - GET    /v1/accounts/{id}                  (read for webhook sync)
//   - GET    /v1/accounts?limit=1               (platform-enabled check)
//   - POST   /v1/account_links                  (onboarding link)
//   - POST   /v1/accounts/{id}/login_links      (Express Dashboard link)
//
// Mirrors the structure of src/billing/stripe-api.service.ts intentionally:
// no Stripe SDK, hand-rolled URL-encoded writes, `protected fetchImpl` for
// hermetic tests, and STRIPE_SECRET_KEY read at call time so tests can mutate
// env per-case without re-instantiating.
//
// "Real or flagged, never fake": every method throws a clear StripeConnectApiError
// on misconfiguration or upstream failure. No silent fallbacks.

const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const STRIPE_API_VERSION = '2024-09-30.acacia';

export class StripeConnectApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly stripeCode: string | null,
    public readonly stripeType: string | null,
    // S-DUNNING-R2: the issuer's decline reason on a card_error
    // (e.g. insufficient_funds), so a failed in-app payment is truthful.
    public readonly declineCode: string | null = null,
    // B-628-11 (R9): Stripe's `Idempotent-Replayed: true` header. Only a
    // replayed answer is the cached result of the key's first execution.
    public readonly idempotentReplayed: boolean = false,
  ) {
    super(message);
    this.name = 'StripeConnectApiError';
  }
}

export interface StripeConnectAccount {
  id: string;
  country?: string;
  default_currency?: string;
  charges_enabled?: boolean;
  payouts_enabled?: boolean;
  details_submitted?: boolean;
  requirements?: Record<string, unknown> | null;
  // Stripe puts the disabled reason inside `requirements.disabled_reason`
  // but also surfaces a top-level `business_profile`/`capabilities`. We only
  // need `requirements` and `requirements.disabled_reason` for Phase 1.
  [k: string]: unknown;
}

export interface StripeAccountLink {
  object: 'account_link';
  url: string;
  expires_at: number;
  created: number;
}

export interface StripeLoginLink {
  object: 'login_link';
  url: string;
  created: number;
}

export interface StripeCustomerObject {
  id: string;
  email?: string | null;
  invoice_settings?: {
    default_payment_method?: string | null;
  } | null;
  [k: string]: unknown;
}

export interface StripeProductObject {
  id: string;
  name: string;
  active: boolean;
  [k: string]: unknown;
}

export interface StripePriceObject {
  id: string;
  product: string;
  active: boolean;
  unit_amount: number;
  currency: string;
  recurring?: { interval: string; interval_count: number } | null;
  [k: string]: unknown;
}

export interface StripePaymentIntentObject {
  id: string;
  client_secret: string;
  [k: string]: unknown;
}

export interface StripeEphemeralKeyObject {
  id: string;
  secret: string;
  [k: string]: unknown;
}

export interface StripeCheckoutSessionObject {
  id: string;
  url: string;
  payment_intent?: string | null;
  subscription?: string | null;
  customer?: string | null;
  status?: string;
  [k: string]: unknown;
}

export interface StripeSubscriptionObject {
  id: string;
  status: string;
  customer?: string | null;
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  canceled_at?: number | null;
  items?: { data?: Array<{ price?: { id?: string } }> };
  metadata?: Record<string, string>;
  [k: string]: unknown;
}

// B-RECUR — a subscription as the native checkout reads it (Stripe-Version
// 2024-09-30.acacia: `latest_invoice.payment_intent` and the subscription's
// own `current_period_end` exist on this version). `latest_invoice` and
// `pending_setup_intent` are present only when expanded.
export interface StripeSubscriptionCheckoutObject extends StripeSubscriptionObject {
  trial_end?: number | null;
  default_payment_method?: string | null;
  latest_invoice?:
    | {
        id?: string;
        amount_due?: number;
        status?: string;
        payment_intent?:
          | {
              id?: string;
              client_secret?: string;
              status?: string;
            }
          | string
          | null;
      }
    | string
    | null;
  pending_setup_intent?:
    | {
        id?: string;
        client_secret?: string;
        status?: string;
        payment_method?: string | null;
      }
    | string
    | null;
}

// B-RECUR — a SetupIntent as the trial-card path reads it. `payment_method`
// is the id when not expanded.
export interface StripeSetupIntentObject {
  id: string;
  status?: string;
  payment_method?: string | null;
  customer?: string | null;
  [k: string]: unknown;
}

// Stripe BalanceTransaction (subset). `amount` / `fee` / `net` are in the
// settlement `currency`; `fee` is Stripe's ACTUAL processing fee for the charge.
export interface StripeBalanceTransactionObject {
  id: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  type?: string;
  [k: string]: unknown;
}

export interface StripeChargeObject {
  id: string;
  amount: number;
  currency?: string;
  amount_refunded?: number;
  refunded?: boolean;
  paid?: boolean;
  status?: string;
  // Destination-charge artefacts. Present only on pre-S-FEE charges.
  transfer?: string | null;
  transfer_data?: { destination?: string | null } | null;
  application_fee?: string | null;
  application_fee_amount?: number | null;
  payment_intent?: string | null;
  invoice?: string | null;
  // String id unless retrieved with expand[]=balance_transaction.
  balance_transaction?: string | StripeBalanceTransactionObject | null;
  payment_method_details?: { type?: string | null } | null;
  [k: string]: unknown;
}

// Client-side deadline for every Stripe Connect API call (ms).
export const STRIPE_CONNECT_TIMEOUT_MS = 10_000;

// S-DUNNING-R2 — an invoice as the dunning paths read it.
export interface StripeInvoiceObject {
  id: string;
  status: string; // draft | open | paid | uncollectible | void
  subscription?: string | null;
  customer?: string | null;
  amount_due?: number;
  amount_paid?: number;
  amount_remaining?: number;
  currency?: string;
  created?: number;
  payment_intent?: string | { id?: string; status?: string; client_secret?: string | null } | null;
  [k: string]: unknown;
}

@Injectable()
export class StripeConnectApiService {
  private readonly logger = new Logger(StripeConnectApiService.name);

  // Timeout for all Stripe API calls. Stripe's p99 is well under 5s;
  // 10s gives headroom for retries without tying up a Fly worker indefinitely.
  // Overridable in tests via subclass.
  protected readonly stripeTimeoutMs: number = STRIPE_CONNECT_TIMEOUT_MS;

  // S-FEE round 8 (B-627-9): the configured client timeout, read by the
  // transfer orchestrator to size how long a sent create may still be in
  // flight at Stripe.
  get requestTimeoutMs(): number {
    return this.stripeTimeoutMs;
  }

  // Overridable in tests via subclass to avoid monkey-patching globalThis.fetch.
  // Wraps every call with an AbortController so hung Stripe connections never
  // block a request thread past stripeTimeoutMs. `fetch` resolves with the
  // headers, so the body is read here, inside the same limit.
  protected fetchImpl: typeof fetch = async (input, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.stripeTimeoutMs);
    try {
      const res = await fetch(input, { ...init, signal: controller.signal });
      const { status, statusText, headers } = res;
      // `null`: a 204 may not carry a body, not even an empty one.
      return new Response((await res.text()) || null, { status, statusText, headers });
    } finally {
      clearTimeout(timer);
    }
  };

  isConfigured(): boolean {
    return !!process.env.STRIPE_SECRET_KEY;
  }

  // Sanity-check the secret looks like a Stripe API key. Returns the key
  // string on success; throws on the wrong shape so the caller can refuse
  // to register Connect routes (see ConnectModule onModuleInit).
  requireSecret(): string {
    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      throw new StripeConnectApiError(
        'STRIPE_SECRET_KEY is unset — Stripe Connect routes are disabled. Set the key in env (sk_test_* in dev, sk_live_* in prod).',
        503,
        'configuration_missing',
        'configuration_error',
      );
    }
    if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(secret)) {
      throw new StripeConnectApiError(
        'STRIPE_SECRET_KEY does not look like a Stripe secret key (expected sk_test_* or sk_live_*).',
        503,
        'configuration_invalid',
        'configuration_error',
      );
    }
    return secret;
  }

  // Platform-enabled probe. Issues GET /v1/accounts?limit=1 — succeeds only
  // when the platform's Stripe account has Connect enabled. Returns true on
  // 2xx; throws a StripeConnectApiError on a Stripe error so callers can
  // surface the dashboard URL the owner needs to visit.
  async assertPlatformEnabled(): Promise<true> {
    const secret = this.requireSecret();
    const res = await this.fetchImpl(`${STRIPE_API_BASE}/accounts?limit=1`, {
      method: 'GET',
      headers: this.commonHeaders(secret),
    });
    if (res.ok) return true;
    const parsed = await this.safeJson(res);
    const errEnvelope =
      parsed && typeof parsed === 'object' && 'error' in (parsed as object)
        ? (parsed as { error: Record<string, unknown> }).error
        : null;
    const code = (errEnvelope?.code as string | undefined) ?? null;
    const type = (errEnvelope?.type as string | undefined) ?? null;
    const messageFromStripe = (errEnvelope?.message as string | undefined) ?? null;
    // Stripe returns 400 with code "account_invalid" or similar when
    // Connect isn't enabled. Map every non-2xx to a 503 from our side so
    // the controller renders the owner-action message.
    throw new StripeConnectApiError(
      `Stripe Connect platform not enabled — visit https://dashboard.stripe.com/connect/overview and click "Get started". (Stripe said: ${messageFromStripe ?? `HTTP ${res.status}`})`,
      503,
      code,
      type,
    );
  }

  async createExpressAccount(args: {
    country?: string;
    email?: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripeConnectAccount> {
    const form: Record<string, string> = {
      type: 'express',
      country: args.country ?? 'US',
      'capabilities[card_payments][requested]': 'true',
      'capabilities[transfers][requested]': 'true',
    };
    if (args.email) form.email = args.email;
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post<StripeConnectAccount>('/accounts', form, args.idempotencyKey);
  }

  async retrieveAccount(accountId: string): Promise<StripeConnectAccount> {
    return this.get<StripeConnectAccount>(`/accounts/${encodeURIComponent(accountId)}`);
  }

  async createAccountLink(args: {
    account: string;
    refreshUrl: string;
    returnUrl: string;
    idempotencyKey: string;
  }): Promise<StripeAccountLink> {
    if (!args.idempotencyKey) {
      throw new Error('createAccountLink requires an idempotencyKey (R19)');
    }
    const form: Record<string, string> = {
      account: args.account,
      refresh_url: args.refreshUrl,
      return_url: args.returnUrl,
      type: 'account_onboarding',
    };
    return this.post<StripeAccountLink>('/account_links', form, args.idempotencyKey);
  }

  async createLoginLink(accountId: string): Promise<StripeLoginLink> {
    return this.post<StripeLoginLink>(`/accounts/${encodeURIComponent(accountId)}/login_links`, {});
  }

  // --- Phase 2-3 — Product / Price / Customer / Checkout ---
  //
  // These calls operate on the PLATFORM account (no Stripe-Account header).
  // Connect destination charges live on the platform; we forward funds to
  // the coach's connected account via `payment_intent_data[transfer_data]`
  // (one_time) or `subscription_data[transfer_data]` (recurring) at
  // checkout time.

  async createCustomer(args: {
    email?: string;
    name?: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripeCustomerObject> {
    const form: Record<string, string> = {};
    if (args.email) form.email = args.email;
    if (args.name) form.name = args.name;
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post<StripeCustomerObject>('/customers', form, args.idempotencyKey);
  }

  async retrieveCustomer(customerId: string): Promise<StripeCustomerObject> {
    return this.get<StripeCustomerObject>(`/customers/${encodeURIComponent(customerId)}`);
  }

  /** Account deletion: removes saved cards and contact details; charges and invoices stay. */
  async deleteCustomer(customerId: string): Promise<{ id: string; deleted: boolean }> {
    return this.delete(`/customers/${encodeURIComponent(customerId)}`);
  }

  async retrievePaymentMethod(paymentMethodId: string): Promise<{
    id: string;
    card?: {
      brand?: string;
      last4?: string;
      exp_month?: number;
      exp_year?: number;
    };
    [k: string]: unknown;
  }> {
    return this.get(`/payment_methods/${encodeURIComponent(paymentMethodId)}`);
  }

  async retrieveSubscription(subscriptionId: string): Promise<StripeSubscriptionObject> {
    return this.get<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    );
  }

  // B-TR4-119 (Sol B-673-1) — one bounded page of a subscription's paid
  // invoices; has_more says whether the page is the complete history.
  async listSubscriptionPaidInvoices(subscriptionId: string): Promise<{
    data?: Array<{ id: string; amount_paid?: number; total?: number }>;
    has_more?: boolean;
  }> {
    const q = new URLSearchParams({ subscription: subscriptionId, status: 'paid', limit: '100' });
    return this.get(`/invoices?${q.toString()}`);
  }

  // B-TR5-119 (B-673-1) — the open invoices a never-billed cancel voids first:
  // one page; has_more says whether it is complete (dunning's listOpenInvoices
  // below follows the cursor instead).
  async listOpenInvoicePage(
    subscriptionId: string,
  ): Promise<{ data?: Array<{ id?: string }>; has_more?: boolean }> {
    const q = new URLSearchParams({ subscription: subscriptionId, status: 'open', limit: '100' });
    return this.get(`/invoices?${q.toString()}`);
  }

  // B-TR6-119 (Sol B-673-1) — uncollectible invoices stay payable (Stripe allows
  // uncollectible -> paid), so the void domain lists them as well.
  async listUncollectibleInvoices(
    subscriptionId: string,
  ): Promise<{ data?: Array<{ id?: string }>; has_more?: boolean }> {
    const q = new URLSearchParams({
      subscription: subscriptionId,
      status: 'uncollectible',
      limit: '100',
    });
    return this.get(`/invoices?${q.toString()}`);
  }

  // B-TR7-120 (B-707-1) — a renewal draft can finalize and be paid, so the
  // never-billed cancel fences drafts as well.
  async listDraftInvoices(
    subscriptionId: string,
  ): Promise<{ data?: Array<{ id?: string }>; has_more?: boolean }> {
    const q = new URLSearchParams({ subscription: subscriptionId, status: 'draft', limit: '100' });
    return this.get(`/invoices?${q.toString()}`);
  }

  // B-TR7-120 (B-707-1) — Stripe never deletes a subscription's draft (it must
  // be finalized, then voided). auto_advance=false: finalizing attempts no
  // payment, so the invoice stays open until the void that follows.
  async finalizeInvoice(invoiceId: string): Promise<{ id?: string; status?: string }> {
    return this.post(`/invoices/${encodeURIComponent(invoiceId)}/finalize`, {
      auto_advance: 'false',
    });
  }

  // Stripe Product — represents the package itself (name, description).
  // One Product per CoachPackage. The Stripe Product id is cached on the
  // CoachPackage row.
  async createProduct(args: {
    name: string;
    description?: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripeProductObject> {
    const form: Record<string, string> = { name: args.name };
    if (args.description) form.description = args.description;
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post<StripeProductObject>('/products', form, args.idempotencyKey);
  }

  // Stripe Price — the dollar amount + interval. Immutable on Stripe:
  // any change to amount/currency/interval mints a new Price. We cache
  // the active Price id on CoachPackage.stripe_price_id; PackagesService
  // clears the cache when price-shaping fields change so checkout mints
  // a fresh Price on the next purchase.
  async createPrice(args: {
    product: string;
    unit_amount: number;
    currency: string;
    // PR-14 — widen interval to include 'week'. CoachPackage already
    // accepts week|month|year per PR-6's pricing config; the Stripe API
    // supports all three. Narrower typing here forced PR-6 weekly
    // packages to be unsellable through any path that calls into this
    // helper.
    recurring?: { interval: 'week' | 'month' | 'year'; interval_count?: number };
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripePriceObject> {
    const form: Record<string, string> = {
      product: args.product,
      unit_amount: String(args.unit_amount),
      currency: args.currency,
    };
    if (args.recurring) {
      form['recurring[interval]'] = args.recurring.interval;
      if (args.recurring.interval_count) {
        form['recurring[interval_count]'] = String(args.recurring.interval_count);
      }
    }
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post<StripePriceObject>('/prices', form, args.idempotencyKey);
  }

  // PR-14 — guest storefront recurring support. Mints a Subscription
  // with `payment_behavior=default_incomplete` so the first invoice's
  // PaymentIntent is created (but unconfirmed) and Stripe returns a
  // client_secret the guest confirms client-side via Stripe Elements.
  // After confirmation the subscription transitions active and the
  // existing `customer.subscription.updated` / `invoice.paid` webhooks
  // claim the ClientPurchase row by stripe_subscription_id — no
  // divergent guest-only subscription claim path.
  //
  // `add_invoice_items` carries the one-time price for one-time+recurring
  // combo packages. Stripe attaches the line to the first invoice so the
  // guest is charged the one-off + the first subscription period in a
  // single PaymentIntent. Skipping `add_invoice_items` (pure recurring)
  // produces a regular first-period charge.
  //
  // S-FEE — separate charges and transfers. The subscription lives on the
  // platform with `on_behalf_of` = the coach's connected account (the coach is
  // the settlement merchant) and NO transfer_data / application fee. Each paid
  // invoice is settled by ChargeSettlementService off `invoice.paid`: it reads
  // the charge's actual Stripe fee and transfers the coach net with
  // source_transaction = that charge (docs.stripe.com/connect/subscriptions:
  // "create the subscription on the platform with on_behalf_of ... Create
  // transfers separately to send funds to the connected account").
  //
  // Idempotency-key is REQUIRED — Stripe collapses retries on the same
  // idempotency_key to the same Subscription, so a network-dropped retry
  // never double-mints.
  async createSubscription(args: {
    customer: string;
    recurringPriceId: string;
    // One-time-price added to the first invoice (combo packages). Omit
    // for pure-recurring.
    oneTimePriceId?: string;
    onBehalfOf: string;
    metadata?: Record<string, string>;
    // B-RECUR (OR-113-2) — free trial: Stripe starts the subscription in
    // `trialing`, the first invoice is $0, and the card is collected up front
    // through `pending_setup_intent` (PaymentSheet setup mode).
    // C-678-1 / B-679-8 (Opus) — `missing_payment_method=cancel` alone does
    // not stop a charge: at trial end Stripe also counts the CUSTOMER's
    // default card (set by the billing portal). So a trial is created with a
    // Stripe-enforced end (`cancel_at_period_end`; a trial's period ends at
    // trial_end) that only setSubscriptionDefaultPaymentMethod lifts, in the
    // same request that makes the attempt's own saved card the default.
    trialPeriodDays?: number;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionCheckoutObject> {
    const form: Record<string, string> = {
      customer: args.customer,
      'items[0][price]': args.recurringPriceId,
      payment_behavior: 'default_incomplete',
      on_behalf_of: args.onBehalfOf,
      // Expand the first invoice + its PaymentIntent so the caller can
      // pull the client_secret without a follow-up Stripe round trip.
      'expand[0]': 'latest_invoice.payment_intent',
      // 3DS / SCA — let Stripe pick the right confirmation flow on the
      // first invoice's PI just like createPaymentIntent above.
      'payment_settings[save_default_payment_method]': 'on_subscription',
      // b#1131 B2 (OPERATOR RULING 6353458098) — cards only. A delayed
      // method (bank debit) can make a subscription active before its first
      // payment settles; a card (Apple Pay and Google Pay are cards) does not.
      'payment_settings[payment_method_types][0]': 'card',
    };
    if (args.oneTimePriceId) {
      form['add_invoice_items[0][price]'] = args.oneTimePriceId;
    }
    if (args.trialPeriodDays && args.trialPeriodDays > 0) {
      form.trial_period_days = String(args.trialPeriodDays);
      form['trial_settings[end_behavior][missing_payment_method]'] = 'cancel';
      form.cancel_at_period_end = 'true';
      form['expand[1]'] = 'pending_setup_intent';
    }
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post('/subscriptions', form, args.idempotencyKey);
  }

  // Checkout Session — the hosted page the client opens to pay. Two
  // payment shapes (mode=payment | subscription) selected by the package.
  //
  // S-FEE — separate charges and transfers. The session charges on the
  // platform with `on_behalf_of` = the coach's connected account (payment
  // and subscription modes alike) and NO transfer_data / application fee.
  // The coach is paid by ChargeSettlementService after the charge settles,
  // from the charge's actual balance_transaction.fee.
  async createCheckoutSession(args: {
    mode: 'payment' | 'subscription';
    customer: string;
    priceId: string;
    quantity?: number;
    successUrl: string;
    cancelUrl: string;
    // Coach's connected account: the settlement merchant (on_behalf_of).
    onBehalfOf: string;
    // Groups the charge with the transfers that settle it (one_time only;
    // Stripe defaults to group_<payment_intent> when omitted).
    transferGroup?: string;
    clientReferenceId?: string;
    metadata?: Record<string, string>;
    subscriptionMetadata?: Record<string, string>;
    paymentIntentMetadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripeCheckoutSessionObject> {
    const form: Record<string, string> = {
      mode: args.mode,
      customer: args.customer,
      success_url: args.successUrl,
      cancel_url: args.cancelUrl,
      'line_items[0][price]': args.priceId,
      'line_items[0][quantity]': String(args.quantity ?? 1),
      // b#1131 B2 (OPERATOR RULING 6353458098) — cards only, so the session
      // completes paid. Stripe shows Apple Pay and Google Pay with `card`.
      'payment_method_types[0]': 'card',
    };
    if (args.clientReferenceId) {
      form.client_reference_id = args.clientReferenceId;
    }
    if (args.mode === 'payment') {
      form['payment_intent_data[on_behalf_of]'] = args.onBehalfOf;
      if (args.transferGroup) {
        form['payment_intent_data[transfer_group]'] = args.transferGroup;
      }
      if (args.paymentIntentMetadata) {
        for (const [k, v] of Object.entries(args.paymentIntentMetadata)) {
          form[`payment_intent_data[metadata][${k}]`] = v;
        }
      }
    } else {
      form['subscription_data[on_behalf_of]'] = args.onBehalfOf;
      if (args.subscriptionMetadata) {
        for (const [k, v] of Object.entries(args.subscriptionMetadata)) {
          form[`subscription_data[metadata][${k}]`] = v;
        }
      }
    }
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    // MoR — automatic tax collection. Stripe detects the customer's
    // jurisdiction and adds the correct VAT/GST/sales tax automatically.
    // Collected tax is remitted by TGP as the Merchant of Record.
    form['automatic_tax[enabled]'] = 'true';

    return this.post<StripeCheckoutSessionObject>('/checkout/sessions', form, args.idempotencyKey);
  }

  // Phase 7 — Payment Sheet (in-app checkout). Creates a PaymentIntent
  // directly on the platform account with destination charges so the
  // mobile Payment Sheet can complete without a browser redirect.
  //
  // Audit #3 P1-10 — destination-charge PaymentIntents now also carry
  // `on_behalf_of` set to the same connected-account id used for
  // transfer_data[destination]. Without on_behalf_of, Stripe treats
  // the platform account as the merchant of record for risk and
  // statement-descriptor purposes, which is wrong for connected-account
  // commerce (the connected coach is the seller). Setting both fields
  // makes the connected account the merchant of record AND the
  // destination of the funds, matching Stripe's documented destination-
  // charge pattern for marketplaces.
  async createPaymentIntent(params: {
    amount: number;
    currency: string;
    // P2-3 — `customer` is optional on Stripe's PaymentIntent endpoint.
    // Guest checkout has no Customer yet; sending `customer=""` is not the
    // same as omitting the field and can be rejected by Stripe.
    customer?: string;
    // Audit #3 P1-10 — connected-account id Stripe should treat as the
    // settlement merchant. S-FEE: the PaymentIntent carries NO
    // transfer_data / application fee (separate charges and transfers); the
    // coach net is transferred after the charge settles.
    onBehalfOf: string;
    // Optional transfer_group tying the charge to its settlement transfers.
    transferGroup?: string;
    metadata: Record<string, string>;
    // The web pay page: its form offers cards only (Apple Pay is a card), and a
    // web payment is taken up for 24 hours only, so no slower method may start.
    cardsOnly?: boolean;
    idempotencyKey: string;
  }): Promise<StripePaymentIntentObject> {
    const form: Record<string, string> = {
      amount: String(params.amount),
      currency: params.currency,
      on_behalf_of: params.onBehalfOf,
      // r48 #1 — 3DS challenge handling.  automatic_payment_methods lets
      // Stripe pick the right method + handle 3DS via the client-side
      // Stripe Elements flow.  allow_redirects=never keeps the SDK from
      // routing the customer to off-host bank redirects we cannot
      // currently complete from the storefront.  The frontend treats
      // `requires_action` as a normal confirm step.
      // b#1131 B2 (OPERATOR RULING 6353458098) — the app's sheet is not pinned
      // to cards: a delayed payment here stays `processing` and grants nothing; access
      // starts only at payment_intent.succeeded (processing is not routed).
      ...(params.cardsOnly
        ? { 'payment_method_types[0]': 'card' }
        : {
            'automatic_payment_methods[enabled]': 'true',
            'automatic_payment_methods[allow_redirects]': 'never',
          }),
    };
    if (typeof params.customer === 'string' && params.customer.length > 0) {
      form.customer = params.customer;
    }
    if (params.transferGroup) form.transfer_group = params.transferGroup;
    for (const [k, v] of Object.entries(params.metadata)) {
      form[`metadata[${k}]`] = v;
    }
    return this.post<StripePaymentIntentObject>('/payment_intents', form, params.idempotencyKey);
  }

  // Phase 7 — create a customer EphemeralKey so the mobile PaymentSheet can
  // read the customer's saved payment methods. PaymentSheet uses only the
  // returned secret, so the Stripe-Version sent here does not have to match
  // the native SDK version (EPHKEY-VERSION-CHECK: the iOS and Android SDKs
  // each send their own, different versions); it is this file's pinned one.
  //
  // R19: every Stripe mutation carries a deterministic Idempotency-Key. Each
  // caller passes one fixed key per client attempt, derived from the parent
  // PaymentIntent, SetupIntent or Subscription key, so retries collapse.
  //
  // EPHKEY-BUCKET-BE (OR-1221-J1): a customer ephemeral key lives about one
  // hour and its lifetime cannot be set, while Stripe answers a repeated
  // Idempotency-Key with its saved first response for at least 24 hours. A
  // fixed key alone would hand an expired key to a Buy tap an hour later, so
  // the key sent to Stripe carries a 30-minute time bucket: a replayed key is
  // at most 30 minutes old (at least 30 minutes left), and retries inside one
  // bucket still collapse. The clock is read at call time; tests override it
  // through a subclass, like fetchImpl.
  protected ephemeralKeyClock: () => number = () => Date.now();

  async createEphemeralKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<{ secret: string }> {
    if (!idempotencyKey) {
      throw new Error('createEphemeralKey requires an idempotencyKey (R19)');
    }
    // Half the key's one-hour life, so a replayed key always has 30 minutes left.
    const EPHEMERAL_KEY_BUCKET_MS = 30 * 60 * 1000;
    const bucket = Math.floor(this.ephemeralKeyClock() / EPHEMERAL_KEY_BUCKET_MS);
    const secret = this.requireSecret();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secret}`,
      'Stripe-Version': STRIPE_API_VERSION,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': `${idempotencyKey}-t${bucket}`,
    };
    const body = new URLSearchParams({ customer: customerId }).toString();
    const res = await this.fetchImpl(`${STRIPE_API_BASE}/ephemeral_keys`, {
      method: 'POST',
      headers,
      body,
    });
    const parsed = await this.parse<StripeEphemeralKeyObject>(res, '/ephemeral_keys');
    return { secret: parsed.secret };
  }

  async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSessionObject> {
    return this.get<StripeCheckoutSessionObject>(
      `/checkout/sessions/${encodeURIComponent(sessionId)}`,
    );
  }

  // Phase 4: read the PaymentIntent so we can extract the destination
  // charge id (`latest_charge`) used as source_transaction on follow-on
  // transfers.
  async retrievePaymentIntent(piId: string): Promise<{
    id: string;
    latest_charge?: string | null;
    charges?: { data?: Array<{ id?: string }> };
    [k: string]: unknown;
  }> {
    return this.get(`/payment_intents/${encodeURIComponent(piId)}`);
  }

  // TWO-SHEETS-BE: cancel an unpaid PaymentIntent. Stripe refuses once it is paid or processing.
  async cancelPaymentIntent(
    paymentIntentId: string,
    idempotencyKey: string,
  ): Promise<{ id: string; status?: string }> {
    return this.post(
      `/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`,
      {},
      idempotencyKey,
    );
  }

  // TWO-SHEETS-BE: end an open hosted checkout. Stripe refuses once it is complete.
  async expireCheckoutSession(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<StripeCheckoutSessionObject> {
    return this.post<StripeCheckoutSessionObject>(
      `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      {},
      idempotencyKey,
    );
  }

  // C5RECEIPTS: expandInvoice brings the invoice lines (the receipt's period).
  async retrieveCharge(
    chargeId: string,
    opts: { expandBalanceTransaction?: boolean; expandInvoice?: boolean } = {},
  ): Promise<StripeChargeObject> {
    const expand = [
      ...(opts.expandBalanceTransaction ? ['expand[]=balance_transaction'] : []),
      ...(opts.expandInvoice ? ['expand[]=invoice'] : []),
    ];
    const query = expand.length > 0 ? `?${expand.join('&')}` : '';
    return this.get(`/charges/${encodeURIComponent(chargeId)}${query}`);
  }

  // Phase 4: create a follow-on Transfer from the platform balance to a
  // connected account. We always pass `source_transaction` so the
  // transfer is drawn from the original charge's funds and reconciles
  // 1:1 against the parent payment in Stripe's books.
  //
  // Idempotency-key is REQUIRED — Stripe will collapse retries to the
  // same Transfer object even on a flaky network.
  // S-FEE — paid invoices of a platform subscription, newest first. Used by
  // the settlement backstop to find every charge of a recurring purchase
  // (first invoice + renewals). `charge` is the invoice's charge id on API
  // version 2024-09-30.acacia.
  // FIX-1225R4: the money check pages through every paid invoice
  // (`starting_after`); a later API version names the charge in `payments`.
  async listInvoices(args: {
    subscription: string;
    status?: 'paid' | 'open' | 'void' | 'uncollectible' | 'draft';
    limit?: number;
    starting_after?: string | null;
  }): Promise<{
    data: Array<{
      id: string;
      amount_paid?: number;
      charge?: string | { id?: string } | null;
      payment_intent?: string | { id?: string } | null;
      payments?: {
        data?: Array<{
          status?: string;
          payment?: {
            charge?: string | { id?: string } | null;
            payment_intent?: string | { id?: string } | null;
          } | null;
        }>;
        has_more?: boolean;
      } | null;
      status?: string;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams({ subscription: args.subscription });
    if (args.status) params.set('status', args.status);
    params.set('limit', String(Math.min(Math.max(args.limit ?? 12, 1), 100)));
    if (args.starting_after) params.set('starting_after', args.starting_after);
    return this.get(`/invoices?${params.toString()}`);
  }

  // B-680-2 — one invoice as Stripe shows it now (draft | open | paid | void |
  // uncollectible). A late invoice.payment_failed is checked against it.
  // S-DUNNING-R2 — `payment_intent` is expanded so the dunning card-update
  // path can hand its client_secret to the app when the bank wants 3DS.
  async retrieveInvoice(invoiceId: string): Promise<StripeInvoiceObject> {
    const q = new URLSearchParams({ 'expand[0]': 'payment_intent' }).toString();
    return this.get<StripeInvoiceObject>(`/invoices/${encodeURIComponent(invoiceId)}?${q}`);
  }

  // S-FEE round 3 (B-627-1) — one page of the platform's PAID invoices created
  // at or after `created_gte` (unix seconds), newest first, continuing after
  // `starting_after`. The settlement sweeper walks these pages to find any
  // invoice charge that has no ChargeSettlement row (a renewal whose webhook
  // was lost). `subscription` and `charge` are ids on 2024-09-30.acacia.
  async listPaidInvoices(args: {
    created_gte: number;
    starting_after?: string | null;
    limit?: number;
  }): Promise<{
    data: Array<{
      id: string;
      amount_paid?: number;
      charge?: string | { id?: string } | null;
      subscription?: string | { id?: string } | null;
      status?: string;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams({ status: 'paid' });
    params.set('created[gte]', String(Math.max(0, Math.floor(args.created_gte))));
    params.set('limit', String(Math.min(Math.max(args.limit ?? 100, 1), 100)));
    if (args.starting_after) params.set('starting_after', args.starting_after);
    return this.get(`/invoices?${params.toString()}`);
  }

  async createTransfer(args: {
    amount: number; // cents
    currency: string;
    destination: string; // acct_*
    source_transaction?: string; // ch_*
    transfer_group?: string;
    description?: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
    // S-FEE round 9 (B-627-9): called synchronously right before the HTTP
    // request starts; when it throws, no request is made and the error
    // propagates (the transfer orchestrator's send-start budget).
    beforeSend?: () => void;
  }): Promise<{
    id: string;
    amount: number;
    currency: string;
    destination: string;
    source_transaction?: string | null;
    [k: string]: unknown;
  }> {
    const form: Record<string, string> = {
      amount: String(args.amount),
      currency: args.currency,
      destination: args.destination,
    };
    if (args.source_transaction) {
      form.source_transaction = args.source_transaction;
    }
    if (args.transfer_group) form.transfer_group = args.transfer_group;
    if (args.description) form.description = args.description;
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post('/transfers', form, args.idempotencyKey, args.beforeSend);
  }

  // S-FEE round 7 (B-627-8) — one page of the platform's transfers to one
  // connected account in one transfer group, created at or after
  // `created_gte` (unix seconds), newest first. Used to establish whether a
  // transfer whose response or receipt was lost exists at Stripe: every TGP
  // transfer carries metadata[tgp_transfer_op] = its idempotency key.
  async listTransfers(args: {
    destination: string;
    transfer_group?: string;
    created_gte?: number;
    limit?: number;
    starting_after?: string | null;
  }): Promise<{
    data: Array<{
      id: string;
      amount: number;
      destination?: string | null;
      source_transaction?: string | null;
      transfer_group?: string | null;
      metadata?: Record<string, string> | null;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams({ destination: args.destination });
    if (args.transfer_group) params.set('transfer_group', args.transfer_group);
    if (typeof args.created_gte === 'number') {
      params.set('created[gte]', String(Math.max(0, Math.floor(args.created_gte))));
    }
    params.set('limit', String(Math.min(Math.max(args.limit ?? 100, 1), 100)));
    if (args.starting_after) params.set('starting_after', args.starting_after);
    return this.get(`/transfers?${params.toString()}`);
  }

  async retrieveTransfer(transferId: string): Promise<{
    id: string;
    amount: number;
    amount_reversed?: number;
    reversed?: boolean;
    destination: string;
    [k: string]: unknown;
  }> {
    return this.get(`/transfers/${encodeURIComponent(transferId)}`);
  }

  async reverseTransfer(args: {
    transfer_id: string;
    amount?: number; // cents; full reversal if omitted
    description?: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
    // S-FEE round 11 (B-682-1): same contract as createTransfer's beforeSend
    // (the reversal send-start budget); when it throws, nothing is sent.
    beforeSend?: () => void;
  }): Promise<{
    id: string;
    transfer: string;
    amount: number;
    [k: string]: unknown;
  }> {
    const form: Record<string, string> = {};
    if (typeof args.amount === 'number') form.amount = String(args.amount);
    if (args.description) form.description = args.description;
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post(
      `/transfers/${encodeURIComponent(args.transfer_id)}/reversals`,
      form,
      args.idempotencyKey,
      args.beforeSend,
    );
  }

  // S-FEE round 4 (B-627-5) — the reversals Stripe recorded on a transfer,
  // newest first. Used to reconcile a reversal whose response was lost: every
  // TGP reversal carries metadata[tgp_reversal_op] = its idempotency key.
  async listTransferReversals(
    transferId: string,
    args: { limit?: number; starting_after?: string | null } = {},
  ): Promise<{
    data: Array<{
      id: string;
      amount: number;
      transfer?: string;
      metadata?: Record<string, string> | null;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(Math.max(args.limit ?? 100, 1), 100)));
    if (args.starting_after) params.set('starting_after', args.starting_after);
    return this.get(`/transfers/${encodeURIComponent(transferId)}/reversals?${params.toString()}`);
  }

  // B-RECUR — read a subscription with its first invoice's PaymentIntent and
  // its pending SetupIntent expanded, so an abandoned native checkout can be
  // reused (same subscription, same PaymentIntent) instead of minting another.
  async retrieveSubscriptionForCheckout(
    subscriptionId: string,
  ): Promise<StripeSubscriptionCheckoutObject> {
    const params = new URLSearchParams();
    params.append('expand[]', 'latest_invoice.payment_intent');
    params.append('expand[]', 'pending_setup_intent');
    return this.get<StripeSubscriptionCheckoutObject>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}?${params.toString()}`,
    );
  }

  // B-RECUR-3 (B-654-5) — every subscription of one platform customer, any
  // status, newest first. The native checkout uses it to find the
  // subscription an uncertain create may have made (matched by
  // metadata.tgp_purchase_id) instead of creating a second one. List reads
  // are consistent (unlike Search), so a miss means Stripe has none.
  // C-679-2 — `createdGte` (unix seconds) bounds the list to subscriptions
  // created since then, so a customer with many ended subscriptions never
  // fills the page with older ones.
  async listSubscriptionsForCustomer(
    customerId: string,
    opts?: { createdGte?: number },
  ): Promise<{ data: StripeSubscriptionObject[]; has_more?: boolean }> {
    const params = new URLSearchParams();
    params.set('customer', customerId);
    params.set('status', 'all');
    params.set('limit', '100');
    if (opts?.createdGte !== undefined) params.set('created[gte]', String(opts.createdGte));
    return this.get(`/subscriptions?${params.toString()}`);
  }

  // C-679-1 — void an open invoice (the first invoice of an incomplete
  // subscription, before that subscription is canceled). Stripe voids only
  // an open or uncollectible invoice, so a paid one is refused, and voiding
  // the first invoice moves an incomplete subscription to incomplete_expired.
  async voidInvoice(
    invoiceId: string,
    idempotencyKey: string,
  ): Promise<{ id: string; status?: string }> {
    return this.post(`/invoices/${encodeURIComponent(invoiceId)}/void`, {}, idempotencyKey);
  }

  // C-679-1 — cancel a trial's pending SetupIntent (before that trial is
  // canceled). Stripe refuses once it succeeded (the card was saved) or while
  // it is processing.
  async cancelSetupIntent(
    setupIntentId: string,
    idempotencyKey: string,
  ): Promise<StripeSetupIntentObject> {
    return this.post<StripeSetupIntentObject>(
      `/setup_intents/${encodeURIComponent(setupIntentId)}/cancel`,
      {},
      idempotencyKey,
    );
  }

  // B-RECUR — the client keeps a plan they scheduled to cancel (undo
  // cancel_at_period_end before the period ends). The idempotency key is per
  // client request, so a later cancel -> keep -> cancel cycle is never
  // collapsed onto an earlier response.
  async resumeSubscription(args: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionObject> {
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      { cancel_at_period_end: 'false' },
      args.idempotencyKey,
    );
  }

  // B-RECUR — read a SetupIntent by id. A subscription's
  // `pending_setup_intent` is null once the SetupIntent succeeded, so the
  // trial-card path reads the SetupIntent itself (id from the stored secret).
  async retrieveSetupIntent(setupIntentId: string): Promise<StripeSetupIntentObject> {
    return this.get<StripeSetupIntentObject>(`/setup_intents/${encodeURIComponent(setupIntentId)}`);
  }

  // B-RECUR — make a card the subscription's default (a trial's saved card,
  // or a card update), so the next invoice charges it.
  // Opus B-678-2 — only `liftTrialEnd` (the trial-card attach, sent before
  // the trial was granted) also lifts the trial's create-time end
  // (B-679-8 Opus: a trial converts only on the attempt's own card). A plain
  // card update never touches cancel_at_period_end, so it never undoes a
  // cancel the client chose.
  async setSubscriptionDefaultPaymentMethod(args: {
    subscriptionId: string;
    paymentMethodId: string;
    idempotencyKey: string;
    liftTrialEnd?: boolean;
  }): Promise<StripeSubscriptionObject> {
    const form: Record<string, string> = { default_payment_method: args.paymentMethodId };
    if (args.liftTrialEnd) form.cancel_at_period_end = 'false';
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      form,
      args.idempotencyKey,
    );
  }

  // Sol/Opus B-679-10 — a trial attempt's own SetupIntent, for when Stripe
  // made no pending one (it can set a trial up off-session, e.g. on the
  // customer's default card). The client confirms it in the native sheet;
  // only its saved card lifts the trial end (setSubscriptionDefaultPaymentMethod).
  async createSetupIntent(args: {
    customer: string;
    onBehalfOf: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<StripeSetupIntentObject & { client_secret?: string }> {
    const form: Record<string, string> = {
      customer: args.customer,
      usage: 'off_session',
      // Stripe refuses an empty on_behalf_of: a client with no destination account omits it.
      ...(args.onBehalfOf ? { on_behalf_of: args.onBehalfOf } : {}),
    };
    for (const [k, v] of Object.entries(args.metadata)) form[`metadata[${k}]`] = v;
    return this.post('/setup_intents', form, args.idempotencyKey);
  }

  // Phase 5: cancel a subscription (used by the dunning sweeper when
  // grace period elapses).
  async cancelSubscription(subId: string): Promise<{
    id: string;
    status: string;
    [k: string]: unknown;
  }> {
    return this.delete(`/subscriptions/${encodeURIComponent(subId)}`);
  }

  // Create a Stripe Billing Portal session for a customer so they can
  // update their payment method. Used for the dunning flow (M10).
  async createBillingPortalSession(args: {
    customerId: string;
    returnUrl: string;
  }): Promise<{ id: string; url: string; [k: string]: unknown }> {
    return this.post('/billing_portal/sessions', {
      customer: args.customerId,
      return_url: args.returnUrl,
    });
  }

  // --- S-DUNNING-R2 — native card update (OR-110-2) and owner rulings 1A/2A ---
  //
  // All on the PLATFORM account (no Stripe-Account header): the client's
  // Customer, the subscription and its invoices live on the platform; funds
  // reach the coach through the S-FEE settlement transfer of each paid
  // charge. Every mutation carries an Idempotency-Key. createSetupIntent,
  // retrieveSetupIntent, setSubscriptionDefaultPaymentMethod, retrieveInvoice
  // and voidInvoice are the shared B-RECUR / B-680-2 / C-679-1 methods above.

  /** Customer default for future invoices (priority 3 in Stripe's order). */
  async setCustomerDefaultPaymentMethod(args: {
    customerId: string;
    paymentMethodId: string;
    idempotencyKey: string;
  }): Promise<StripeCustomerObject> {
    return this.post<StripeCustomerObject>(
      `/customers/${encodeURIComponent(args.customerId)}`,
      { 'invoice_settings[default_payment_method]': args.paymentMethodId },
      args.idempotencyKey,
    );
  }

  /** Open (finalized, unpaid) invoices of one subscription, newest first. */
  /**
   * Every open invoice on a subscription, following Stripe's `has_more`
   * cursor (S-DUNNING-R3 B-628-4: a single page silently dropped invoices
   * past the first 10). A partial list is never returned: past the page cap
   * or on a malformed page this throws, so callers never act on (charge,
   * void, quote) an incomplete set.
   */
  async listOpenInvoices(
    subscriptionId: string,
    opts: { pageSize?: number; maxPages?: number } = {},
  ): Promise<StripeInvoiceObject[]> {
    const pageSize = Math.min(Math.max(opts.pageSize ?? 100, 1), 100);
    const maxPages = Math.max(opts.maxPages ?? 10, 1);
    const all: StripeInvoiceObject[] = [];
    let startingAfter: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const params: Record<string, string> = {
        subscription: subscriptionId,
        status: 'open',
        limit: String(pageSize),
      };
      if (startingAfter) params.starting_after = startingAfter;
      const q = new URLSearchParams(params).toString();
      const res = await this.get<{ data?: StripeInvoiceObject[]; has_more?: boolean }>(
        `/invoices?${q}`,
      );
      if (!Array.isArray(res?.data)) {
        throw new StripeConnectApiError(
          'Stripe returned a malformed invoice list',
          502,
          'invoice_list_malformed',
          'api_error',
        );
      }
      all.push(...res.data);
      const last = res.data[res.data.length - 1];
      if (res.has_more !== true) return all;
      if (!last?.id) {
        throw new StripeConnectApiError(
          'Stripe invoice list said has_more without a cursor',
          502,
          'invoice_list_malformed',
          'api_error',
        );
      }
      startingAfter = last.id;
    }
    throw new StripeConnectApiError(
      `Open invoice list exceeded ${maxPages * pageSize} invoices`,
      502,
      'invoice_list_incomplete',
      'api_error',
    );
  }

  /**
   * Attempt payment of one open invoice with an explicit payment method,
   * on-session (the client is in the app, having just saved the card). The
   * invoice owns exactly one PaymentIntent, so this and any Stripe retry
   * confirm the SAME PaymentIntent: an invoice can be paid at most once.
   * Stripe answers 402 `invoice_payment_intent_requires_action` when the
   * bank wants 3DS; the caller then hands the invoice's PaymentIntent
   * client_secret to the app.
   */
  async payInvoice(args: {
    invoiceId: string;
    paymentMethodId: string;
    idempotencyKey: string;
  }): Promise<StripeInvoiceObject> {
    return this.post<StripeInvoiceObject>(
      `/invoices/${encodeURIComponent(args.invoiceId)}/pay`,
      { payment_method: args.paymentMethodId, off_session: 'false' },
      args.idempotencyKey,
    );
  }

  /**
   * PF-7-BE: retry one open invoice off-session with the card Stripe already
   * has (the client is not in the app). Same one-PaymentIntent rule as
   * payInvoice: the invoice can be paid at most once; the key makes a resent
   * call the same call.
   */
  async retryInvoiceOffSession(args: {
    invoiceId: string;
    idempotencyKey: string;
  }): Promise<StripeInvoiceObject> {
    return this.post<StripeInvoiceObject>(
      `/invoices/${encodeURIComponent(args.invoiceId)}/pay`,
      { off_session: 'true' },
      args.idempotencyKey,
    );
  }

  /**
   * R-DISPUTE-PAUSE: pause collection on a subscription. `void` voids every
   * invoice Stripe generates while paused, so nothing accrues or is charged
   * for the paused time; the subscription keeps its price and card.
   */
  async pauseSubscriptionCollection(args: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionObject> {
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      { 'pause_collection[behavior]': 'void' },
      args.idempotencyKey,
    );
  }

  /** R-DISPUTE-PAUSE coach restart: clear pause_collection (empty unsets). */
  async resumeSubscriptionCollection(args: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionObject> {
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      { pause_collection: '' },
      args.idempotencyKey,
    );
  }

  /**
   * CLOSED-PLAN-BE: what one period costs from today, as Stripe would bill it (discount, tax and credit in it).
   * A preview: nothing is made or changed. Docs: Create a preview invoice; Prorations (proration_behavior none).
   */
  async previewPeriodFromToday(subscriptionId: string): Promise<Omit<StripeInvoiceObject, 'id'>> {
    const q = new URLSearchParams({
      subscription: subscriptionId,
      'subscription_details[billing_cycle_anchor]': 'now',
      'subscription_details[proration_behavior]': 'none',
    });
    return this.get(`/invoices/upcoming?${q.toString()}`);
  }

  /**
   * CLOSED-PLAN-BE: collection goes on and the billing date moves to today, without proration: one bill for one period
   * from today (`latest_invoice`). default_incomplete: Stripe tries no card for it; the caller pays it.
   */
  async restartSubscriptionPeriod(args: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionObject> {
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      {
        pause_collection: '',
        billing_cycle_anchor: 'now',
        proration_behavior: 'none',
        payment_behavior: 'default_incomplete',
      },
      args.idempotencyKey,
    );
  }

  /**
   * Stop collection on an open invoice without forgiving it: Stripe makes
   * no further attempt; it can still be paid by hand.
   */
  async markInvoiceUncollectible(args: {
    invoiceId: string;
    idempotencyKey: string;
  }): Promise<StripeInvoiceObject> {
    return this.post<StripeInvoiceObject>(
      `/invoices/${encodeURIComponent(args.invoiceId)}/mark_uncollectible`,
      {},
      args.idempotencyKey,
    );
  }

  /**
   * Voluntary cancel outside dunning (owner 13:43 option A): the client keeps
   * access through the period already paid, no refund, no proration.
   */
  async setCancelAtPeriodEnd(args: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<StripeSubscriptionObject> {
    return this.post<StripeSubscriptionObject>(
      `/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
      { cancel_at_period_end: 'true', proration_behavior: 'none' },
      args.idempotencyKey,
    );
  }

  // --- Phase 6 — Payout readiness, balance, refunds, disputes ---
  //
  // All four read methods use Stripe's `Stripe-Account` header to scope
  // the call to the coach's connected account, so platform credentials
  // never expose data from another coach. Refund creation runs on the
  // platform account (refunding the charge we created on the platform).

  // Stripe Balance object — { available[], pending[], connect_reserved[], ... }.
  // Scoped to the connected account via Stripe-Account header.
  async retrieveBalance(connectedAccountId: string): Promise<{
    available: Array<{ amount: number; currency: string }>;
    pending: Array<{ amount: number; currency: string }>;
    connect_reserved?: Array<{ amount: number; currency: string }>;
    instant_available?: Array<{ amount: number; currency: string }>;
    [k: string]: unknown;
  }> {
    return this.getOnAccount(`/balance`, connectedAccountId);
  }

  // List payouts on a connected account, newest first. Used for the
  // payout-readiness widget ("last paid out ...").
  async listPayouts(args: {
    connectedAccountId: string;
    limit?: number;
    status?: string; // pending | in_transit | paid | failed | canceled
  }): Promise<{
    data: Array<{
      id: string;
      amount: number;
      currency: string;
      status: string;
      arrival_date?: number;
      failure_message?: string | null;
      automatic?: boolean;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(args.limit ?? 10, 100)));
    if (args.status) params.set('status', args.status);
    return this.getOnAccount(`/payouts?${params.toString()}`, args.connectedAccountId);
  }

  // List balance transactions for a connected account — needed for the
  // Stripe-fee column in the admin payment-ops view (the `fee` field on a
  // balance transaction is the per-charge processing fee, which we don't
  // get directly from the Charge object on Destination charges).
  async listBalanceTransactions(args: {
    connectedAccountId: string;
    limit?: number;
    type?: string; // charge | refund | payout | transfer | adjustment | ...
    payout?: string; // filter to a specific payout id
  }): Promise<{
    data: Array<{
      id: string;
      amount: number;
      net: number;
      fee: number;
      currency: string;
      type: string;
      source?: string;
      created?: number;
      [k: string]: unknown;
    }>;
    has_more?: boolean;
  }> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(args.limit ?? 25, 100)));
    if (args.type) params.set('type', args.type);
    if (args.payout) params.set('payout', args.payout);
    return this.getOnAccount(`/balance_transactions?${params.toString()}`, args.connectedAccountId);
  }

  // Round 11 (B-683-1): one page of a charge's refunds, newest first, each with its
  // balance transaction (the debit in the SETTLEMENT currency).
  async listChargeRefunds(
    charge: string,
    startingAfter: string | null,
  ): Promise<{
    data: Array<{
      id: string;
      status?: string;
      amount?: number;
      currency?: string;
      balance_transaction?: unknown;
    }>;
    has_more?: boolean;
  }> {
    const q = new URLSearchParams({ charge, limit: '100', 'expand[]': 'data.balance_transaction' });
    if (startingAfter) q.set('starting_after', startingAfter);
    return this.get(`/refunds?${q.toString()}`);
  }

  // Retrieve a single Refund (used for webhook handlers + admin lookup).
  async retrieveRefund(refundId: string): Promise<{
    id: string;
    amount: number;
    currency: string;
    charge?: string | null;
    payment_intent?: string | null;
    status: string;
    reason?: string | null;
    failure_reason?: string | null;
    [k: string]: unknown;
  }> {
    return this.get(`/refunds/${encodeURIComponent(refundId)}`);
  }

  // Create a refund on the platform charge.
  //
  // S-FEE: `reverse_transfer` / `refund_application_fee` only apply to
  // destination charges (transfer_data + application fee). They default to
  // OFF; callers pass them only for a legacy destination charge. For
  // separate-charge-and-transfer charges the coach's share is recovered by
  // ChargeSettlementService (transfer reversal, then netting) when the
  // charge.refunded webhook lands.
  //
  // Idempotency-key is REQUIRED — collapses retries to the same Refund.
  async createRefund(args: {
    charge_id: string;
    amount?: number; // cents; omit = full
    reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
    reverse_transfer?: boolean;
    refund_application_fee?: boolean;
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<{
    id: string;
    amount: number;
    currency: string;
    charge?: string | null;
    status: string;
    [k: string]: unknown;
  }> {
    const form: Record<string, string> = { charge: args.charge_id };
    if (typeof args.amount === 'number') form.amount = String(args.amount);
    if (args.reason) form.reason = args.reason;
    if (args.reverse_transfer === true) form.reverse_transfer = 'true';
    if (args.refund_application_fee === true) form.refund_application_fee = 'true';
    if (args.metadata) {
      for (const [k, v] of Object.entries(args.metadata)) {
        form[`metadata[${k}]`] = v;
      }
    }
    return this.post('/refunds', form, args.idempotencyKey);
  }

  async retrieveDispute(disputeId: string): Promise<{
    id: string;
    amount: number;
    currency: string;
    charge?: string | null;
    status: string;
    reason?: string | null;
    evidence_details?: { due_by?: number; submission_count?: number; has_evidence?: boolean };
    balance_transactions?: Array<{
      id: string;
      amount: number;
      fee?: number;
      net?: number;
      type?: string;
    }>;
    [k: string]: unknown;
  }> {
    return this.get(`/disputes/${encodeURIComponent(disputeId)}`);
  }

  // GET that adds the Stripe-Account header so the request is scoped to a
  // connected account (used for balance, payouts, balance transactions).
  protected async getOnAccount<T>(path: string, connectedAccountId: string): Promise<T> {
    const secret = this.requireSecret();
    try {
      const res = await this.fetchImpl(`${STRIPE_API_BASE}${path}`, {
        method: 'GET',
        headers: {
          ...this.commonHeaders(secret),
          'Stripe-Account': connectedAccountId,
        },
      });
      return this.parse<T>(res, path);
    } catch (err) {
      this.handleFetchError(err, path);
    }
  }

  private async delete<T>(path: string): Promise<T> {
    const secret = this.requireSecret();
    try {
      const res = await this.fetchImpl(`${STRIPE_API_BASE}${path}`, {
        method: 'DELETE',
        headers: this.commonHeaders(secret),
      });
      return this.parse<T>(res, path);
    } catch (err) {
      this.handleFetchError(err, path);
    }
  }

  private commonHeaders(secret: string): Record<string, string> {
    return {
      Authorization: `Bearer ${secret}`,
      'Stripe-Version': STRIPE_API_VERSION,
    };
  }

  private async get<T>(path: string): Promise<T> {
    const secret = this.requireSecret();
    try {
      const res = await this.fetchImpl(`${STRIPE_API_BASE}${path}`, {
        method: 'GET',
        headers: this.commonHeaders(secret),
      });
      return this.parse<T>(res, path);
    } catch (err) {
      this.handleFetchError(err, path);
    }
  }

  private async post<T>(
    path: string,
    form: Record<string, string>,
    idempotencyKey?: string,
    beforeSend?: () => void,
  ): Promise<T> {
    const secret = this.requireSecret();
    const headers: Record<string, string> = {
      ...this.commonHeaders(secret),
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const body = new URLSearchParams(form).toString();
    // No await between this check and the request start.
    if (beforeSend) beforeSend();
    try {
      const res = await this.fetchImpl(`${STRIPE_API_BASE}${path}`, {
        method: 'POST',
        headers,
        body,
      });
      return this.parse<T>(res, path);
    } catch (err) {
      this.handleFetchError(err, path);
    }
  }

  // Map fetch-level AbortError (timeout) to a clean StripeConnectApiError
  // with status 503 so callers can surface a typed 503 instead of a raw
  // DOMException bubbling up through NestJS.
  private handleFetchError(err: unknown, path: string): never {
    const isAbort =
      err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
    if (isAbort) {
      throw new StripeConnectApiError(
        `Stripe API timed out after ${this.stripeTimeoutMs}ms on ${path}`,
        503,
        'request_timeout',
        'api_connection_error',
      );
    }
    throw err;
  }

  private async parse<T>(res: Response, path: string): Promise<T> {
    const parsed = await this.safeJson(res);
    if (!res.ok) {
      const errEnvelope =
        parsed && typeof parsed === 'object' && 'error' in (parsed as object)
          ? (parsed as { error: Record<string, unknown> }).error
          : null;
      const message =
        (errEnvelope?.message as string | undefined) ?? `Stripe API ${res.status} on ${path}`;
      const code = (errEnvelope?.code as string | undefined) ?? null;
      const type = (errEnvelope?.type as string | undefined) ?? null;
      const declineCode = (errEnvelope?.decline_code as string | undefined) ?? null;
      const replayed = res.headers?.get?.('idempotent-replayed') === 'true';
      throw new StripeConnectApiError(message, res.status, code, type, declineCode, replayed);
    }
    return parsed as T;
  }

  private async safeJson(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
}
