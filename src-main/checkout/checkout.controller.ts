import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CoachOrOwnerGuard } from '../common/guards/coach-or-owner.guard';
import { SkipClientEntitlement } from '../common/decorators/skip-client-entitlement.decorator';
import { StripeConnectApiError } from '../connect/stripe-connect-api.service';
import { THROTTLER_NAMES, THROTTLER_ROUTE_LIMITS } from '../throttler/throttler.config';
import { CheckoutService } from './checkout.service';
import { isPlanRenewalEnabled } from './plan-renewal/plan-renewal.cadence';
import { inProgress, isKeyInUse } from './subscription-errors';
import { INVITE_CODE_PATTERN } from '../invite-codes/invite-codes.service';

// Allowed URL schemes for redirect URLs. We only accept our own deep-link
// scheme and https so Stripe cannot be tricked into redirecting to arbitrary
// origins. This is an allow-list, not a regex: the value must START with one
// of these prefixes.
const ALLOWED_URL_PREFIXES = ['growthproject://', 'com.growthproject.app://', 'https://'] as const;

function isAllowedUrl(url: string | undefined): boolean {
  if (!url) return true; // undefined is fine — we use the env default
  return ALLOWED_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

// Runtime-validated request body for session creation.
// class-validator decorators run at the controller boundary via ValidationPipe
// so TypeScript types alone no longer protect us at runtime.
export class CreateCheckoutDto {
  @IsUUID()
  package_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  // Only our deep-link scheme or https are valid redirect targets.
  @Matches(/^(growthproject:\/\/|com\.growthproject\.app:\/\/|https:\/\/)/, {
    message: 'success_url must start with growthproject://, com.growthproject.app://, or https://',
  })
  success_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^(growthproject:\/\/|com\.growthproject\.app:\/\/|https:\/\/)/, {
    message: 'cancel_url must start with growthproject://, com.growthproject.app://, or https://',
  })
  cancel_url?: string;
}

export class CreatePaymentIntentDto {
  @IsUUID()
  package_id!: string;

  @IsUUID()
  idempotency_key!: string;

  // B-PACKAGE-135, #ALM-E109 — a coachless client's join code: buys any package the server lists
  // for that code's coach.
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(INVITE_CODE_PATTERN)
  join_code?: string;
}

// Client-facing: open a Stripe Checkout session for a package and read
// the list of past / current purchases.
//
// All routes are JWT-authed. Any authenticated user can open a checkout
// (mobile clients, web). The package itself enforces ownership via the
// coach_id <-> coach relationship.

@ApiTags('checkout')
@Controller('v1/checkout')
@UseGuards(JwtAuthGuard)
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
export class CheckoutController {
  constructor(private checkout: CheckoutService) {}

  // Any authenticated user can mint a Stripe Checkout session for a coach
  // package. Students are the primary buyer; a coach can also buy another
  // coach's package, and OWNER for QA/support. NOT a guest route — the
  // service uses req.user.id to scope the purchase. Rate-limited by
  // CHECKOUT_MINT throttler to prevent session-mint abuse.
  @Roles('student', 'coach', 'owner')
  @Post('sessions')
  @Throttle({
    [THROTTLER_NAMES.CHECKOUT_MINT]: {
      ttl: 3_600_000,
      limit: THROTTLER_ROUTE_LIMITS.CHECKOUT_MINT_PER_HOUR,
    },
  })
  async createSession(@Request() req: AuthedRequest, @Body() body: CreateCheckoutDto) {
    // Double-check URL allow-list (belt-and-suspenders; class-validator
    // Matches decorator above is the first gate).
    if (!isAllowedUrl(body.success_url) || !isAllowedUrl(body.cancel_url)) {
      throw new HttpException(
        {
          error: 'INVALID_URL',
          message: 'Redirect URLs must use the growthproject:// scheme or https://',
        },
        400,
      );
    }
    try {
      return await this.checkout.createCheckoutForClient(req.user.id, body);
    } catch (err) {
      throw this.mapStripeError(err);
    }
  }

  // Any authenticated user mints a PaymentIntent for the native (mobile)
  // checkout flow. Same role surface and rate limit as the Checkout
  // sessions endpoint above — not a guest route; idempotency key is
  // required at the DTO layer to make retries safe.
  @Roles('student', 'coach', 'owner')
  @Post('payment-intent')
  @Throttle({
    [THROTTLER_NAMES.CHECKOUT_MINT]: {
      ttl: 3_600_000,
      limit: THROTTLER_ROUTE_LIMITS.CHECKOUT_MINT_PER_HOUR,
    },
  })
  async createPaymentIntent(@Request() req: AuthedRequest, @Body() body: CreatePaymentIntentDto) {
    try {
      return await this.checkout.createPaymentIntentForClient(req.user.id, body);
    } catch (err) {
      throw this.mapStripeError(err);
    }
  }

  // Lists the requesting user's own past/current purchases. Scoped by
  // req.user.id; never accepts a user_id query. Any authenticated user
  // may inspect their own purchase history.
  @Roles('student', 'coach', 'owner')
  @Get('purchases')
  @SkipClientEntitlement()
  async listPurchases(
    @Request() req: AuthedRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    // M11 fix: use hasMore from the service (limit+1 probe) instead of
    // inferring "more pages" from result.length === limit.
    const { items, hasMore } = await this.checkout.listForClient(req.user.id, {
      cursor,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    const next_cursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
    return { purchases: items, next_cursor };
  }

  // Returns whether the requesting user has an active entitlement for a
  // given package/coach. Scoped by req.user.id; the mobile client polls
  // this after returning from Stripe-hosted checkout.
  @Roles('student', 'coach', 'owner')
  @Get('entitlement')
  @SkipClientEntitlement()
  async checkEntitlement(
    @Request() req: AuthedRequest,
    @Query('package_id') packageId?: string,
    @Query('coach_user_id') coachUserId?: string,
  ) {
    const active = await this.checkout.hasActiveEntitlement(req.user.id, {
      packageId,
      coachUserId,
    });
    // Compatibility: mobile EntitlementProvider reads `result.active`; legacy
    // callers read `result.entitlement_active`. Return both during the
    // transition window so neither side breaks.
    // RENEWAL-BE: with FEATURE_PLAN_RENEWAL on, the caller's renewal state with
    // their current coach (none | ended | revoked, popup_due). Off: no key.
    const renewal = isPlanRenewalEnabled()
      ? await this.checkout.planRenewal(req.user.id, coachUserId)
      : undefined;
    return { active, entitlement_active: active, ...(renewal ? { renewal } : {}) };
  }

  // Returns the requesting user's saved payment method summary (last4 +
  // brand). Scoped by req.user.id; surfaces nothing about other users.
  @Roles('student', 'coach', 'owner')
  @Get('payment-method')
  @SkipClientEntitlement()
  async paymentMethod(@Request() req: AuthedRequest) {
    return this.checkout.getSavedPaymentMethodForClient(req.user.id);
  }

  /**
   * POST /v1/checkout/billing-portal
   *
   * Creates a Stripe Billing Portal session for the requesting client so
   * they can update their payment method during a dunning window.
   *
   * M10 fix: surfaces the update-card URL to past-due clients instead
   * of leaving `dunning.update_card_url` null.
   */
  // Creates a Stripe Billing Portal session for the requesting user to
  // update their payment method during a dunning window. Scoped by
  // req.user.id; portal URLs are single-tenant and time-limited.
  @Roles('student', 'coach', 'owner')
  @Post('billing-portal')
  @SkipClientEntitlement()
  async createBillingPortal(@Request() req: AuthedRequest) {
    try {
      return await this.checkout.createBillingPortalSession(req.user.id);
    } catch (err) {
      throw this.mapStripeError(err);
    }
  }

  /**
   * GET /v1/checkout/sessions/:sessionId/confirm
   *
   * Called after the client returns from the Stripe-hosted checkout page
   * (via the success deep-link). Verifies the session belongs to the
   * requesting user and returns the actual payment status from Stripe.
   *
   * M9 fix: previously the mobile client ignored the session_id entirely
   * and just polled the generic entitlement endpoint. This endpoint
   * uses the specific session id to confirm payment so webhook lag
   * doesn't cause a false "pending" state.
   */
  // Confirms a Stripe Checkout session belongs to the requesting user.
  // Service does the ownership check FIRST against `clientPurchase`
  // (`stripe_checkout_session_id` + `client_user_id = req.user.id`) and
  // throws 404 on miss, so neither a foreign session nor a nonexistent
  // session can be probed via `payment_status`. After local match, Stripe
  // is consulted for live payment_status.
  @Roles('student', 'coach', 'owner')
  @Get('sessions/:sessionId/confirm')
  @SkipClientEntitlement()
  async confirmSession(@Param('sessionId') sessionId: string, @Request() req: AuthedRequest) {
    try {
      return await this.checkout.confirmSession(sessionId, req.user.id);
    } catch (err) {
      throw this.mapStripeError(err);
    }
  }

  // PR-15A — buyer-visible drops for one of THEIR purchases. Backs the
  // mobile PurchaseUnpackScreen + Deliverables tab (the PR-13 frozen
  // typed contract: clientPaymentsApi.getPurchaseDrops) and the SSR
  // thank-you page (A3).
  //
  // Auth: JwtAuthGuard at the class level. Service-layer IDOR rule:
  // `purchase.client_user_id === req.user.id`; cross-user → 404 (NOT
  // 403; no existence leak — mirrors the requireOwned pattern in
  // coach-media.service.ts). Unknown purchaseId also → 404.
  //
  // Response: `{ drops: BuyerDropView[] }` (envelope). The mobile unwrap
  // helper accepts envelope OR bare array but we always ship the envelope.
  //
  // Filter applied at the SQL WHERE: status IN ('pending','due','dispatching',
  // 'fired','delivered'), returned as pending / due / fired (S-MWB-3 B-640-12).
  // failed/canceled/skipped are master-plan §1 #10 "COACH_ALERT" rows;
  // never shown to the buyer.
  //
  // Order: COALESCE(fired_at, fire_at, created_at) ASC.
  //
  // SkipClientEntitlement: the buyer must be able to see their drops
  // even if the package's entitlement is expired/canceled — they still
  // own the historical purchase.
  @Roles('student', 'coach', 'owner')
  @Get('purchases/:purchaseId/drops')
  @SkipClientEntitlement()
  async listPurchaseDrops(@Request() req: AuthedRequest, @Param('purchaseId') purchaseId: string) {
    return this.checkout.listDropsForBuyer(req.user.id, purchaseId);
  }

  private mapStripeError(err: unknown): HttpException {
    if (isKeyInUse(err)) return inProgress(false);
    if (err instanceof HttpException) return err;
    if (err instanceof StripeConnectApiError) {
      const status = err.httpStatus >= 400 && err.httpStatus < 600 ? err.httpStatus : 502;
      return new HttpException(
        {
          error: 'STRIPE_CHECKOUT_ERROR',
          message: err.message,
          stripeCode: err.stripeCode,
        },
        status,
      );
    }
    return new HttpException(
      { error: 'INTERNAL', message: (err as Error)?.message ?? 'Unknown error' },
      500,
    );
  }
}

// Coach-side: read purchases on the coach's own roster (revenue feed).
@ApiTags('checkout')
@Controller('v1/coach/purchases')
@UseGuards(JwtAuthGuard, CoachOrOwnerGuard)
export class CoachPurchasesController {
  constructor(private checkout: CheckoutService) {}

  // Coach reads the list of purchases on THEIR OWN roster (revenue feed).
  // Scoped by req.user.id in the service — never accepts a coach_id
  // query, so no cross-coach data leakage. Students must never see this:
  // it exposes other students' purchase identifiers, amounts, and dates.
  @Roles('coach', 'owner')
  @Get()
  async list(
    @Request() req: AuthedRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    // M11 fix: same limit+1 probe pattern.
    const { items, hasMore } = await this.checkout.listForCoach(req.user.id, {
      cursor,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    const next_cursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
    return { purchases: items, next_cursor };
  }
}
