import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ConnectAccount } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { requireConnectOnboardingUrls } from './connect-onboarding-urls';
import { StripeConnectApiError, StripeConnectApiService } from './stripe-connect-api.service';

// ConnectService is the system of record for ConnectAccount rows.
//
// Real-or-flagged contract: every method that talks to Stripe will either
// (a) return a real Stripe response and persist the mirror, or (b) throw a
// StripeConnectApiError surfacing the upstream error verbatim. There is no
// "fake success" path.

export interface ConnectAccountView extends ConnectAccount {
  is_fully_onboarded: boolean;
}

// B-CONNECT-126: at most one not-ready re-read per Stripe account per minute
// in this process, so a client tapping Buy again and again cannot fan out
// Stripe calls. Each re-read is itself bounded by the Stripe client timeout.
export const CONNECT_NOT_READY_SYNC_COOLDOWN_MS = 60_000;

@Injectable()
export class ConnectService {
  private readonly logger = new Logger(ConnectService.name);

  constructor(
    private prisma: PrismaService,
    private stripeConnect: StripeConnectApiService,
  ) {}

  // Create (or return existing) Express account for a coach. Idempotent:
  // a second call with the same coach returns the row created by the first.
  async createAccountForCoach(
    coachUserId: string,
    opts: { country?: string; email?: string } = {},
  ): Promise<ConnectAccountView> {
    const existing = await this.prisma.connectAccount.findUnique({
      where: { coach_user_id: coachUserId },
    });
    if (existing) return this.withDerived(existing);

    // Resolve coach email if not supplied — Stripe Express uses it as the
    // pre-fill on the onboarding webview.
    let email = opts.email;
    if (!email) {
      const user = await this.prisma.user.findUnique({
        where: { id: coachUserId },
        select: { email: true },
      });
      email = user?.email ?? undefined;
    }

    const stripeAccount = await this.stripeConnect.createExpressAccount({
      country: opts.country ?? 'US',
      email,
      metadata: { tgp_coach_user_id: coachUserId },
      // Idempotency: one Stripe Express account per coach. Replays at the
      // Stripe edge collapse onto the same account row.
      idempotencyKey: `connect-account-${coachUserId}`,
    });

    const row = await this.prisma.connectAccount.create({
      data: {
        coach_user_id: coachUserId,
        stripe_account_id: stripeAccount.id,
        country: stripeAccount.country ?? opts.country ?? 'US',
        default_currency: stripeAccount.default_currency ?? 'usd',
        charges_enabled: !!stripeAccount.charges_enabled,
        payouts_enabled: !!stripeAccount.payouts_enabled,
        details_submitted: !!stripeAccount.details_submitted,
        requirements_due: (stripeAccount.requirements as object | null | undefined) ?? undefined,
        disabled_reason: this.extractDisabledReason(stripeAccount),
      },
    });
    return this.withDerived(row);
  }

  // Mint a one-time hosted onboarding link. Caller (mobile app) opens it.
  // `createIfMissing` (the Get paid route): make the coach's Express account
  // first when there is none, after the address check below.
  async createOnboardingLink(
    coachUserId: string,
    opts: { createIfMissing?: boolean } = {},
  ): Promise<{ url: string; expires_at: number }> {
    // STRIPE-READY-BE: the addresses first (built from FLY_APP_NAME when unset,
    // connect-onboarding-urls.ts), so a missing or bad one answers 503 before
    // anything is read or made: never an unused Express account.
    const { refreshUrl, returnUrl } = requireConnectOnboardingUrls();
    const row =
      opts.createIfMissing &&
      !(await this.prisma.connectAccount.findUnique({ where: { coach_user_id: coachUserId } }))
        ? await this.createAccountForCoach(coachUserId)
        : await this.requireRow(coachUserId);
    // OR-1221-K1: a disconnected coach ("Connect Stripe again") gets a new
    // Express account first; the link is for the row's current account.
    const account = row.deauthorized_at ? await this.reconnectWithNewAccount(row) : row;
    // GET-PAID-LINK-BE: a new key for every ask, so every ask gets a new link.
    // A Stripe account link opens once and expires within minutes, and Stripe
    // answers a repeated key with its saved first answer: a key shared by two
    // asks hands the coach a link that is already used up. The key is made here,
    // once per ask, so a repeat of the same HTTP request keeps it.
    const idempotencyKey = `account_link:${coachUserId}:${account.stripe_account_id}:${randomUUID()}`;
    const link = await this.stripeConnect.createAccountLink({
      account: account.stripe_account_id,
      refreshUrl,
      returnUrl,
      idempotencyKey,
    });
    return { url: link.url, expires_at: link.expires_at };
  }

  // OR-1221-K1 (CONNECT-FOLLOWUP-BE): TGP makes Express accounts, and for an
  // Express account the disconnect means the account was closed, so Stripe
  // gives it no working onboarding link. Make the coach a new Express account
  // (createAccountForCoach's email and metadata, in the country of the old
  // one) under a key that names the old account: connect-account-<coach>
  // would replay the old account, and two taps at once send the same key, so
  // Stripe makes one account. One conditional write moves the row from the
  // old account to the new one; a request that lost the race re-reads the row.
  // A Stripe refusal leaves the row as it was. Late events for the old account
  // find no row, since syncFromStripe and markDeauthorized look up by account.
  private async reconnectWithNewAccount(row: ConnectAccount): Promise<ConnectAccount> {
    const coachUserId = row.coach_user_id;
    const user = await this.prisma.user.findUnique({
      where: { id: coachUserId },
      select: { email: true },
    });
    const country = row.country || 'US';
    const stripeAccount = await this.stripeConnect.createExpressAccount({
      country,
      email: user?.email ?? undefined,
      metadata: { tgp_coach_user_id: coachUserId },
      idempotencyKey: `connect-account-${coachUserId}-after-${row.stripe_account_id}`,
    });
    const swapped = await this.prisma.connectAccount.updateMany({
      where: {
        coach_user_id: coachUserId,
        stripe_account_id: row.stripe_account_id,
        deauthorized_at: { not: null },
      },
      data: {
        stripe_account_id: stripeAccount.id,
        deauthorized_at: null,
        country: stripeAccount.country ?? country,
        default_currency: stripeAccount.default_currency ?? 'usd',
        charges_enabled: !!stripeAccount.charges_enabled,
        payouts_enabled: !!stripeAccount.payouts_enabled,
        details_submitted: !!stripeAccount.details_submitted,
        requirements_due: (stripeAccount.requirements as object | null | undefined) ?? undefined,
        disabled_reason: this.extractDisabledReason(stripeAccount),
      },
    });
    if (swapped.count === 1) {
      this.logger.log(
        `createOnboardingLink: code=CONNECT_RECONNECTED_NEW_ACCOUNT coach=${coachUserId} old=${row.stripe_account_id} new=${stripeAccount.id}`,
      );
    }
    return this.requireRow(coachUserId);
  }

  // Mint an Express Dashboard login link. Stripe rejects this until the
  // account has `charges_enabled: true`, so we pre-check and throw a clean
  // 409 instead of bubbling Stripe's 400.
  async createDashboardLoginLink(coachUserId: string): Promise<{ url: string }> {
    const row = await this.requireRow(coachUserId);
    if (!row.charges_enabled) {
      throw new ConflictException({
        error: 'CONNECT_ONBOARDING_INCOMPLETE',
        message:
          'Stripe Express Dashboard is not available until onboarding is complete (charges_enabled=true). Finish the onboarding link first.',
      });
    }
    const link = await this.stripeConnect.createLoginLink(row.stripe_account_id);
    return { url: link.url };
  }

  // GET /v1/connect/accounts/me (Settings > Payouts). While the saved status
  // is not ready, re-read the account from Stripe through syncFromStripe,
  // the same write the account.updated webhook makes, so the coach's screen
  // and the checkout payout gate agree even if that webhook never arrives
  // (B-COND-1). A failed Stripe read keeps the saved status.
  async getStatusForCoach(coachUserId: string): Promise<ConnectAccountView | null> {
    const row = await this.prisma.connectAccount.findUnique({
      where: { coach_user_id: coachUserId },
    });
    if (!row) return null;
    const saved = this.withDerived(row);
    if (saved.is_fully_onboarded || row.deauthorized_at) return saved;
    try {
      const synced = await this.syncFromStripe(row.stripe_account_id);
      return synced ? this.withDerived(synced) : saved;
    } catch (err) {
      const cls = err instanceof StripeConnectApiError ? 'stripe' : 'other';
      this.logger.warn(
        `getStatusForCoach: sync failed for coach=${coachUserId} code=CONNECT_STATUS_SYNC_FAILED class=${cls}`,
      );
      return saved;
    }
  }

  // B-CONNECT-126: the in-app Buy gates and GET /coach/connect/status read
  // the saved row, and account.updated for a coach's Express account does not
  // reach the platform webhook. Callers pass a row they found NOT ready; this
  // re-reads it from Stripe through syncFromStripe (the same write as the
  // webhook) and returns the fresh row. Inside the cooldown, for a
  // deauthorized row, or on any failure it returns the saved row unchanged,
  // so the caller gives today's answer and never an exception.
  private readonly notReadySyncAt = new Map<string, number>();

  async refreshNotReady(row: ConnectAccount): Promise<ConnectAccount> {
    if (row.deauthorized_at) return row;
    const now = Date.now();
    const last = this.notReadySyncAt.get(row.stripe_account_id);
    if (last !== undefined && now - last < CONNECT_NOT_READY_SYNC_COOLDOWN_MS) return row;
    this.notReadySyncAt.set(row.stripe_account_id, now);
    try {
      return (await this.syncFromStripe(row.stripe_account_id)) ?? row;
    } catch (err) {
      const cls = err instanceof StripeConnectApiError ? 'stripe' : 'other';
      this.logger.warn(
        `refreshNotReady: sync failed for coach=${row.coach_user_id} code=CONNECT_NOT_READY_SYNC_FAILED class=${cls}`,
      );
      return row;
    }
  }

  // Webhook side. Re-read from Stripe (single source of truth) and update
  // the mirror. Safe to call on every account.* event.
  async syncFromStripe(stripeAccountId: string): Promise<ConnectAccount | null> {
    const row = await this.prisma.connectAccount.findUnique({
      where: { stripe_account_id: stripeAccountId },
    });
    if (!row) {
      this.logger.warn(
        `syncFromStripe: no ConnectAccount mirror for ${stripeAccountId} — ignoring webhook`,
      );
      return null;
    }
    // OR-1221-K1: as refreshNotReady, a disconnected row stays as it is, so a
    // late Stripe answer never turns charges or payouts back on.
    if (row.deauthorized_at) return row;
    let stripeAccount;
    try {
      stripeAccount = await this.stripeConnect.retrieveAccount(stripeAccountId);
    } catch (err) {
      if (err instanceof StripeConnectApiError) {
        this.logger.warn(
          `syncFromStripe: Stripe rejected retrieve(${stripeAccountId}) code=CONNECT_ACCOUNT_RETRIEVE_FAILED status=${Number(err.httpStatus) || 0}`,
        );
        return row;
      }
      throw err;
    }
    return this.writeMirror(row, stripeAccount);
  }

  // PF-7-BE: the coach's account freshly re-read from Stripe (the same mirror
  // write as syncFromStripe). `fresh` is false when Stripe gave no answer, so
  // the caller can tell a stale saved row from a fresh one. No row = null.
  async freshAccountForCoach(
    coachUserId: string,
  ): Promise<{ row: ConnectAccount | null; fresh: boolean }> {
    const row = await this.prisma.connectAccount.findUnique({
      where: { coach_user_id: coachUserId },
    });
    if (!row) return { row: null, fresh: true };
    if (row.deauthorized_at) return { row, fresh: true };
    try {
      const stripeAccount = await this.stripeConnect.retrieveAccount(row.stripe_account_id);
      return { row: await this.writeMirror(row, stripeAccount), fresh: true };
    } catch (err) {
      this.logger.warn(
        `freshAccountForCoach: no fresh read code=CONNECT_ACCOUNT_RETRIEVE_FAILED status=${
          err instanceof StripeConnectApiError ? Number(err.httpStatus) || 0 : 0
        }`,
      );
      return { row, fresh: false };
    }
  }

  // LS-1319-1 C1: the guards above check the row as read before the Stripe
  // call, and a disconnect (markDeauthorized, or a disconnect and "Connect
  // Stripe again") can commit while that call is in flight. So the write
  // names the row, its account and an empty mark in one UPDATE ... WHERE
  // (Prisma: a where on non-unique fields). When it matches nothing (P2025)
  // the late answer is dropped and the caller gets the row as it is now.
  private async writeMirror(
    row: ConnectAccount,
    stripeAccount: Awaited<ReturnType<StripeConnectApiService['retrieveAccount']>>,
  ): Promise<ConnectAccount | null> {
    try {
      return await this.prisma.connectAccount.update({
        where: { id: row.id, stripe_account_id: row.stripe_account_id, deauthorized_at: null },
        data: {
          country: stripeAccount.country ?? row.country,
          default_currency: stripeAccount.default_currency ?? row.default_currency,
          charges_enabled: !!stripeAccount.charges_enabled,
          payouts_enabled: !!stripeAccount.payouts_enabled,
          details_submitted: !!stripeAccount.details_submitted,
          requirements_due: (stripeAccount.requirements as object | null | undefined) ?? undefined,
          disabled_reason: this.extractDisabledReason(stripeAccount),
        },
      });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'P2025') throw err;
      this.logger.warn(
        `writeMirror: code=CONNECT_MIRROR_SKIPPED_DISCONNECTED coach=${row.coach_user_id}`,
      );
      return this.prisma.connectAccount.findUnique({ where: { id: row.id } });
    }
  }

  // Called on account.application.deauthorized. The row stays, marked
  // deauthorized, with charges and payouts off; Stripe reads no longer write
  // to it (syncFromStripe's guard and writeMirror's condition, LS-1319-1 C1).
  // While it is marked, the coach's money is held and plans end (the
  // DEAUTH-MONEY-BE job). "Connect Stripe again" (createOnboardingLink) makes
  // the coach a new Express account and moves the row to it, clearing the mark.
  async markDeauthorized(stripeAccountId: string): Promise<void> {
    const row = await this.prisma.connectAccount.findUnique({
      where: { stripe_account_id: stripeAccountId },
    });
    if (!row) {
      this.logger.warn(`markDeauthorized: no ConnectAccount mirror for ${stripeAccountId}`);
      return;
    }
    await this.prisma.connectAccount.update({
      where: { stripe_account_id: stripeAccountId },
      data: {
        deauthorized_at: new Date(),
        charges_enabled: false,
        payouts_enabled: false,
      },
    });
  }

  private async requireRow(coachUserId: string): Promise<ConnectAccount> {
    const row = await this.prisma.connectAccount.findUnique({
      where: { coach_user_id: coachUserId },
    });
    if (!row) {
      throw new NotFoundException({
        error: 'CONNECT_ACCOUNT_NOT_FOUND',
        message:
          'No Stripe Connect account for this coach yet. Call POST /v1/connect/accounts/create first.',
      });
    }
    return row;
  }

  private extractDisabledReason(account: {
    requirements?: Record<string, unknown> | null;
  }): string | null {
    const req = account.requirements;
    if (!req || typeof req !== 'object') return null;
    const r = (req as Record<string, unknown>)['disabled_reason'];
    return typeof r === 'string' ? r : null;
  }

  private withDerived(row: ConnectAccount): ConnectAccountView {
    return {
      ...row,
      is_fully_onboarded:
        !!row.charges_enabled &&
        !!row.payouts_enabled &&
        !!row.details_submitted &&
        !row.deauthorized_at,
    };
  }
}
