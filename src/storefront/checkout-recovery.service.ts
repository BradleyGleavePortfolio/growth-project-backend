import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { CoachPackage } from '@prisma/client';
import { formatMoney } from '../connect/fees/payout-notice-copy';
import { PrismaService } from '../prisma.service';
import { EmailService } from '../email/email.service';
import { EmailTemplateKey } from '../email/email.types';
import { describeFailure } from '../observability/log-pii';
import { cadence } from './pay-page.html';
import { resumeUrl } from './storefront-links';
import { COACHING_COACH } from '../packages/coach-selling';
import {
  CODE_INVALID_MESSAGE,
  CODE_MAX_WRONG,
  CODE_TTL_SECONDS,
  buyerRefusal,
  buyerVerdict,
  codeSlot,
  findBuyerAccount,
  firstNameOf,
  hashCode,
  mintBuyerToken,
  newCode,
  recoverySecretKey,
  sameHash,
  type BuyerVerdict,
} from './buyer-check';

// r48 #5 — magic-link recovery for abandoned checkouts.
//
// Flow:
//   1. Storefront calls POST /v1/packages/public/join/:token/checkout/send-recovery-link
//      with { guest_email }.
//   2. Server validates that a GuestCheckout row exists for (token,
//      email) in a recoverable state (pending), mints a 15-minute JWT
//      keyed by CHECKOUT_RECOVERY_SECRET, and emails a deep link.
//   3. Guest clicks; storefront calls
//      GET /v1/packages/public/join/:token/checkout/resume/:jwt
//      which verifies the JWT and redirects to the SSR checkout page
//      with the share_token + guest_checkout_id in the URL.
//
// Rate limit: 3 emails/hour/email. Enforced by a Prisma read against
// EmailSendLog (existing idempotency table) — keyed by the same
// idempotency_key we send into EmailService.send.
//
// JWT shape:
//   { share_token, email, guest_checkout_id, type: 'checkout_recovery' }
//   issued via jose HS256 against CHECKOUT_RECOVERY_SECRET.
//
// Security:
//   * 15-minute exp limits replay window.
//   * email is bound into the JWT — a stolen link cannot be reused
//     by another buyer.
//   * verify() rejects token if it doesn't match the URL-path
//     share_token, so an attacker who sniffs one coach's link
//     cannot trade it for a different coach's checkout.

const RECOVERY_JWT_TTL_SECONDS = 15 * 60;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1h
const RATE_LIMIT_MAX = 3;
const RECOVERY_TYPE = 'checkout_recovery';

// A276-P1-3 — single-use guard.
//
// Every recovery JWT now carries a random `jti` claim (uuidv4).
// On verifyToken, after all signature/expiry/row checks pass, we
// SET co:rec:jti:<jti> 1 EX 900 NX (atomic) — if the key already
// exists (previously consumed within the 15-minute exp window) we
// throw the SAME enumeration-resistant `RECOVERY_TOKEN_INVALID` 404
// as every other failure leg (A276-F5-P1-2). SET NX is the LAST
// step of verification so a failing earlier check (bad signature,
// expired, GuestCheckout missing) does not consume the token.
//
// Backwards compatibility: tokens minted before this commit have no
// `jti` claim. Those tokens are now rejected with the generic
// `RECOVERY_TOKEN_INVALID` error — acceptable because they expire in
// at most 15 minutes and the security improvement (no replay) is
// worth the brief disruption to in-flight magic links.
const RECOVERY_JTI_REDIS_PREFIX = 'co:rec:jti:';
const RECOVERY_MEMORY_CAP = 1024;
// GUEST-ELIGIBILITY — hashed buyer codes and their try counters.
const BUYER_CODE_PREFIX = 'co:bv:code:';
const BUYER_TRIES_PREFIX = 'co:bv:try:';

interface RecoveryClaims extends JWTPayload {
  st: string; // share_token
  em: string; // email
  gid: string; // guest_checkout_id
  type: typeof RECOVERY_TYPE;
  jti: string; // random uuid — single-use guard key
}

@Injectable()
export class CheckoutRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CheckoutRecoveryService.name);

  // Redis is used to atomically mark a `jti` as consumed (SETNX). Mirrors
  // CheckoutIdempotencyService's pattern (dynamic ioredis import, lazy
  // connect, in-memory fallback for dev/test boots without REDIS_URL).
  // A different key prefix keeps the namespace clean.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private redis: any | null = null;
  /** In-memory fallback for dev/test boots without REDIS_URL. Single
   * process only — production MUST set REDIS_URL or replays across
   * Fly machines remain possible. */
  private readonly memory = new Map<string, number>(); // key -> expiresAtMs
  /** GUEST-ELIGIBILITY — in-memory code store for dev/test (hashed values only). */
  private readonly codes = new Map<string, { v: string; exp: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly email?: EmailService,
  ) {}

  async onModuleInit(): Promise<void> {
    const redisUrl = this.config.get<string>('REDIS_URL');
    // A276-F5-P2-1+2 — default-secure NODE_ENV handling. Two operational
    // failure modes the prior code missed:
    //   1. NODE_ENV unset (Fly machine re-imaged, fly.toml env block deleted,
    //      ConfigService failed to load .env): the old `?? 'development'`
    //      default silently demoted a misdeployed prod to the in-memory
    //      fallback — exactly the cross-machine-replay window the P1-1 fix
    //      was designed to close. Decacorn pattern is "default secure":
    //      treat unset/undefined as production.
    //   2. NODE_ENV='staging': staging mirrors prod topology (multiple
    //      machines behind a load balancer, real Redis). The strict
    //      `=== 'production'` check dropped staging to in-memory, leaving
    //      the same cross-machine replay bug exposed in any non-literal-prod
    //      multi-machine env. Treat staging as fail-closed alongside prod.
    // Only an EXPLICIT 'development' or 'test' value enables the fallback.
    // A276-F5-P3-3 — normalize NODE_ENV for trim/case fragility. A value
    // like ' production' (whitespace from a docker-compose interpolation
    // gotcha) or 'Production' (case) would have failed the strict ===
    // check and silently demoted prod. .trim().toLowerCase() hardens both.
    const nodeEnvRaw = this.config.get<string>('NODE_ENV') ?? process.env.NODE_ENV ?? undefined;
    const nodeEnv =
      typeof nodeEnvRaw === 'string' ? nodeEnvRaw.trim().toLowerCase() || undefined : undefined;
    const isProd = !nodeEnv || nodeEnv === 'production' || nodeEnv === 'staging';
    if (!redisUrl) {
      // A276-F5-P1-1 / F5-P2-1+2 — REDIS_URL is REQUIRED in any
      // multi-machine env (production, staging, or env-unset "unknown =
      // assume prod"). The in-memory fallback is single-process only;
      // with ≥2 Fly machines behind a load balancer it cannot enforce
      // single-use across the cluster, which defeats the whole point of
      // the single-use guard.
      if (isProd) {
        const envLabel = nodeEnv ?? '<unset>';
        const refusal =
          `CheckoutRecoveryService: REDIS_URL is required in ${envLabel} — refusing to boot. ` +
          'The in-memory single-use guard is single-process and unsafe across the Fly cluster.';
        this.logger.error(refusal);
        throw new Error(refusal);
      }
      this.logger.log(
        'CheckoutRecoveryService: REDIS_URL unset — using in-memory single-use guard (single-process, dev/test only)',
      );
      return;
    }
    try {
      // Dynamic import so unit tests + dev boots without ioredis still work.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { default: Redis } = await import('ioredis');
      this.redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
      await this.redis.connect();
      this.logger.log('CheckoutRecoveryService: Redis single-use guard connected');
    } catch (err) {
      // A276-F5-P1-1 / F5-P2-1+2 — fail CLOSED in any multi-machine env
      // (production, staging, or env-unset "unknown = assume prod"). A
      // boot-time Redis outage previously silently demoted us to the
      // in-memory guard, re-opening the cross-machine replay window the
      // JWT-jti work was designed to close. Refuse to start instead — the
      // process supervisor (Fly) will retry until Redis is reachable.
      const detail = err instanceof Error ? err.message : 'unknown';
      if (isProd) {
        this.logger.error(
          `CheckoutRecoveryService: Redis connect failed in production — refusing to boot: ${detail}`,
        );
        // Best-effort cleanup of any half-open client before bubbling.
        try {
          this.redis?.disconnect?.();
        } catch {
          /* ignore — we're already aborting boot */
        }
        this.redis = null;
        throw err instanceof Error
          ? err
          : new Error(`CheckoutRecoveryService Redis connect failed: ${detail}`);
      }
      this.logger.warn(
        `CheckoutRecoveryService: Redis unavailable in ${nodeEnv ?? '<unset>'}, falling back to in-memory (dev/test only): ${detail}`,
      );
      this.redis = null;
    }
  }

  /**
   * Send a recovery link to the guest's email.  Returns { sent: true }
   * even when there's no matching checkout — we never reveal that an
   * email has (or hasn't) attempted a checkout.  Rate limit is enforced
   * via EmailService's idempotency_key collision (returns 'skipped' on
   * a duplicate), plus a Prisma read against EmailSendLog for the
   * hourly cap.
   */
  async sendRecoveryLink(shareToken: string, email: string): Promise<{ sent: true }> {
    if (!this.email) {
      // Legacy boot without EmailModule — silently return success so
      // we don't leak the configuration state.
      return { sent: true };
    }

    // Find the most recent recoverable checkout for this (token, email).
    // We constrain to status='pending' AND expires_at > now so an
    // expired or terminal row does not generate a link.
    const checkout = await this.prisma.guestCheckout.findFirst({
      where: {
        guest_email: email.toLowerCase(),
        status: 'pending',
        expires_at: { gt: new Date() },
        package: { share_token: shareToken },
      },
      orderBy: { created_at: 'desc' },
      include: {
        package: {
          select: {
            name: true,
            recurring_amount_cents: true,
            recurring_interval: true,
            recurring_interval_count: true,
          },
        },
      },
    });

    if (!checkout) {
      // No actionable checkout — silently succeed to avoid email
      // enumeration. The audit team called this out as a P2 follow-up
      // on a different PR; we honor it here from day one.
      return { sent: true };
    }

    // Enforce the 3/hr/email rate limit.  We count recovery emails
    // sent to this address in the last hour by reading EmailSendLog
    // directly — the table already exists and is indexed on
    // (recipient_email, status). Only this service writes the key prefix, so
    // it alone says which emails count, whatever template they used.
    const recentCount = await this.prisma.emailSendLog.count({
      where: {
        recipient_email: email.toLowerCase(),
        idempotency_key: { startsWith: 'checkout-recovery:' },
        created_at: { gte: new Date(Date.now() - RATE_LIMIT_WINDOW_MS) },
      },
    });
    if (recentCount >= RATE_LIMIT_MAX) {
      // C-611-17: the checkout id, never any part of the address.
      this.logger.warn(
        `recovery rate-limit hit for checkout=${checkout.id} (count=${recentCount})`,
      );
      return { sent: true };
    }

    const jwt = await this.mintJwt(shareToken, email, checkout.id);
    const link = resumeUrl(this.config.get<string>('STOREFRONT_BASE_URL'), shareToken, jwt);

    // Idempotency key includes the checkout id + minute bucket so
    // honest retries within the same minute collapse, but a brand-new
    // request after the bucket rolls succeeds.
    const minuteBucket = Math.floor(Date.now() / 60_000);
    const idempotencyKey = `checkout-recovery:${checkout.id}:${minuteBucket}`;
    const snapshot = (checkout.package_snapshot ?? {}) as Record<string, unknown>;

    try {
      await this.email.send({
        to: email,
        template: EmailTemplateKey.CHECKOUT_UNFINISHED,
        idempotencyKey,
        data: {
          recipient_name: checkout.guest_name,
          package_name: snapshot.name || checkout.package.name,
          amount_display: this.priceText(snapshot, checkout.package),
          resume_url: link,
        },
      });
    } catch (err) {
      // Email failures are best-effort.  Returning { sent: true } is
      // safe because the caller cannot distinguish between
      // "we sent it but it bounced" and "we sent it successfully"
      // anyway.
      this.logger.error(
        `recovery email failed for checkout=${checkout.id}: ${describeFailure(err)}`,
      );
    }
    return { sent: true };
  }

  /**
   * Verify a recovery JWT and return the underlying claims. Throws
   * NotFoundException for any failure (expired, tampered, wrong token,
   * unknown checkout) — never leaks which leg failed.
   */
  async verifyToken(
    expectedShareToken: string,
    token: string,
  ): Promise<{ share_token: string; email: string; guest_checkout_id: string }> {
    let claims: RecoveryClaims;
    try {
      const { payload } = await jwtVerify(token, this.getTokenKey(), {
        algorithms: ['HS256'],
      });
      claims = payload as RecoveryClaims;
    } catch {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    if (claims.type !== RECOVERY_TYPE) {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    if (typeof claims.st !== 'string' || claims.st !== expectedShareToken) {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    if (typeof claims.em !== 'string' || typeof claims.gid !== 'string') {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    // A276-P1-3 — require `jti`. Legacy tokens (pre-this-commit) without
    // a jti claim cannot be marked single-use and so are no longer
    // accepted. The 15-min exp bounds the disruption.
    if (typeof claims.jti !== 'string' || claims.jti.length === 0) {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    // Cross-check the GuestCheckout row still exists + matches.
    const row = await this.prisma.guestCheckout.findUnique({
      where: { id: claims.gid },
    });
    if (
      !row ||
      row.guest_email.toLowerCase() !== claims.em.toLowerCase() ||
      row.expires_at < new Date()
    ) {
      throw new NotFoundException({
        error: 'RECOVERY_TOKEN_INVALID',
        message: 'This recovery link is no longer valid.',
      });
    }
    // A276-P1-3 — single-use guard. Done LAST in verification so a token
    // is only consumed once every other check has passed. If Redis is
    // configured but errors out, we FAIL CLOSED — better to deny a
    // legitimate retry than to allow a replay.
    //
    // A276-F5-P3-2 — residual timing-oracle decision (DOCUMENTED, NOT FIXED).
    // Failure legs that reach this point (Redis SETNX or in-memory check,
    // legs 7-9 in the enumeration-resistance test) take a network round-trip
    // (~0.5-5ms for Redis, ~0µs for in-memory) longer than legs 1-6 (which
    // return before any Redis call). An attacker with millisecond-resolution
    // timing across many requests could in theory distinguish "this JWT
    // was structurally valid + matched a real GuestCheckout row" from
    // "this JWT failed an earlier check (signature/typ/share-token/expiry)".
    //
    // ACCEPTED as a residual P3 for this service for two reasons:
    //   1. Threat model: a payment-recovery link is much less sensitive
    //      than a password-reset link — the worst case is an attacker
    //      who already has a stolen JWT learns the structural validity
    //      bit, which they could also learn by just trying the link.
    //      The timing oracle does NOT leak the token or any other user's
    //      data, and the 15-min exp + single-use bound the damage.
    //   2. Constant-time mitigation would require either (a) inserting a
    //      Redis call into every early-fail leg (invasive, increases
    //      cluster load on adversarial input) or (b) a sleep-floor on
    //      every response (~50ms latency hit on the happy path for every
    //      legitimate retry). Both trade real user pain for a marginal
    //      hardening against an attacker who already has the JWT.
    // If we ever reuse this surface for a higher-sensitivity flow
    // (password reset, account takeover recovery) revisit and add a
    // sleep-floor + a normalized checkRedis call on every leg.
    await this.markJtiConsumedOrThrow(claims.jti);
    return {
      share_token: claims.st,
      email: claims.em,
      guest_checkout_id: claims.gid,
    };
  }

  /**
   * Atomically claim the JWT's `jti` as "consumed" via Redis SET NX EX with
   * a TTL matching the JWT's exp (900s). FAILS CLOSED if the backing store
   * is unreachable. On collision OR fail-closed, throws the SAME
   * enumeration-resistant NotFoundException(RECOVERY_TOKEN_INVALID) shape
   * as every other verifyToken failure leg — see the contract documented
   * on verifyToken (A276-F5-P1-2).
   */
  private async markJtiConsumedOrThrow(jti: string): Promise<void> {
    const key = `${RECOVERY_JTI_REDIS_PREFIX}${jti}`;
    if (this.redis) {
      let setResult: unknown;
      try {
        // SET NX EX — atomic. Returns 'OK' if we won (first use), null otherwise.
        setResult = await this.redis.set(key, '1', 'EX', RECOVERY_JWT_TTL_SECONDS, 'NX');
      } catch (err) {
        // Fail closed: Redis is the source of truth for single-use; if
        // we cannot reach it we must not allow the token through.
        //
        // A276-F5-P1-2 — the wire response is the *same* generic
        // RECOVERY_TOKEN_INVALID 404 as every other failure leg so an
        // attacker who captured a recovery link cannot distinguish
        // "link was real and is now consumed" / "backing store is down" /
        // "link never existed". Ops keep the distinction via the log.
        this.logger.error(
          `recovery single-use guard: Redis SET NX failed, denying (reason=fail-closed-store-unreachable): ${describeFailure(err)}`,
        );
        throw this.invalidTokenError();
      }
      if (setResult !== 'OK') {
        // A276-F5-P1-2 — replay attempt. Log the distinction, return
        // the generic 404 on the wire so the response is indistinguishable
        // from a tampered/expired/unknown-checkout link.
        this.logger.warn(
          'recovery single-use guard: replay attempt rejected (reason=jti-already-consumed)',
        );
        throw this.invalidTokenError();
      }
      return;
    }
    // No Redis — in-memory fallback (dev/test only).
    this.memoryClaimOrThrow(key);
  }

  private memoryClaimOrThrow(key: string): void {
    const now = Date.now();
    const existing = this.memory.get(key);
    if (existing !== undefined && existing > now) {
      // A276-F5-P1-2 — same uniform response as the Redis branch.
      this.logger.warn(
        'recovery single-use guard: replay attempt rejected (reason=jti-already-consumed-memory)',
      );
      throw this.invalidTokenError();
    }
    // Lazy GC + cap to keep the map bounded across long-running test runs.
    if (this.memory.size >= RECOVERY_MEMORY_CAP) {
      for (const [k, exp] of this.memory) {
        if (exp <= now) this.memory.delete(k);
      }
      if (this.memory.size >= RECOVERY_MEMORY_CAP) {
        const firstKey = this.memory.keys().next().value;
        if (firstKey !== undefined) this.memory.delete(firstKey);
      }
    }
    this.memory.set(key, now + RECOVERY_JWT_TTL_SECONDS * 1000);
  }

  /**
   * Test seam — clears the in-memory single-use set between cases.
   *
   * A276-F5-P3-4 — runtime-guarded. Carried over from the prior audit
   * (F5-P2-1) and a foot-gun: a misuse in production code could wipe
   * state. The simpler decacorn fix (vs. moving the seam to a test-only
   * file) is a hard runtime guard — throw immediately if invoked outside
   * the test environment. Symmetric with the default-secure NODE_ENV
   * handling in onModuleInit: only an EXPLICIT 'test' env unlocks it.
   */
  resetForTests(): void {
    const envRaw = process.env.NODE_ENV;
    const env = typeof envRaw === 'string' ? envRaw.trim().toLowerCase() : undefined;
    if (env !== 'test') {
      throw new Error(
        'CheckoutRecoveryService.resetForTests() called outside the test environment. ' +
          'This method is a test-only seam; calling it in dev/staging/prod would wipe ' +
          'the in-memory single-use set and is unsafe.',
      );
    }
    this.memory.clear();
    this.codes.clear();
  }

  /**
   * A276-F5-P3-1 — disconnect cleanup belt. Without this, a Redis client
   * created in onModuleInit lives until process exit, leaking the
   * connection across hot reloads (nest start --watch) and graceful
   * restarts. Graceful path: client.quit() with a 2s timeout so a hung
   * server can't block module destruction; force path: disconnect().
   * Errors are swallowed — we're already on the teardown path and the
   * supervisor will reap the process.
   */
  async onModuleDestroy(): Promise<void> {
    const client = this.redis;
    if (!client) return;
    this.redis = null;
    try {
      // Race quit() against a 2s timeout. If the broker is hung, the
      // graceful quit can stall indefinitely; the force-disconnect floor
      // ensures teardown completes.
      await Promise.race([
        (async () => {
          if (typeof client.quit === 'function') {
            await client.quit();
          }
        })(),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('quit-timeout')), 2_000).unref?.(),
        ),
      ]);
      this.logger.log('CheckoutRecoveryService: Redis client quit() OK');
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'unknown';
      this.logger.warn(
        `CheckoutRecoveryService: Redis quit() failed or timed out, forcing disconnect: ${detail}`,
      );
      try {
        client.disconnect?.();
      } catch {
        /* ignore — we're tearing down */
      }
    }
  }

  /**
   * A276-F5-P1-2 — single source of the enumeration-resistant error
   * shape. Every verifyToken failure leg (including replay collision
   * and Redis fail-closed) must throw exactly this so an attacker
   * cannot distinguish them via the wire response. The class doc on
   * verifyToken promises this contract; this helper enforces it.
   */
  // ── GUEST-ELIGIBILITY: the email code (owner #170-2) ─────────────────
  // POST …/checkout/check-email. Says only whether the email has a TGP
  // account. Both answers return after the same two indexed reads; the code
  // email is sent off the response path so "existing" is not slower.
  async checkBuyerEmail(
    shareToken: string,
    email: string,
  ): Promise<{ account: 'new' | 'existing' }> {
    await this.sellingPackage(shareToken);
    const account = await findBuyerAccount(this.prisma, email);
    if (!account) return { account: 'new' };
    void this.sendBuyerCode(shareToken, email, account.name).catch((err) => {
      this.logger.error(`buyer code send crashed: ${describeFailure(err)}`);
    });
    return { account: 'existing' };
  }

  /** Mints, stores (hashed) and emails a fresh code; at most 3 per email per hour. */
  async sendBuyerCode(shareToken: string, email: string, name: string): Promise<boolean> {
    if (!this.email) return false;
    const to = email.toLowerCase();
    const recent = await this.prisma.emailSendLog.count({
      where: {
        recipient_email: to,
        template_key: EmailTemplateKey.BUYER_EMAIL_CODE,
        created_at: { gte: new Date(Date.now() - RATE_LIMIT_WINDOW_MS) },
      },
    });
    if (recent >= RATE_LIMIT_MAX) {
      this.logger.warn(`buyer code rate-limit hit (count=${recent})`);
      return false;
    }
    const key = this.getTokenKey();
    const slot = codeSlot(key, to, shareToken);
    const code = newCode();
    await this.kvSet(`${BUYER_CODE_PREFIX}${slot}`, hashCode(key, slot, code));
    await this.kvDel(`${BUYER_TRIES_PREFIX}${slot}`);
    await this.email.send({
      to,
      template: EmailTemplateKey.BUYER_EMAIL_CODE,
      // One key per minted code: a resend replaces the stored code, so it must
      // never be deduped into the earlier email (EmailService skips a reused key).
      idempotencyKey: `buyer-code:${randomUUID()}`,
      data: { first_name: firstNameOf(name), code },
    });
    return true;
  }

  /**
   * POST …/checkout/verify-code. Single use, 10-minute expiry, 5 tries per
   * code. A right code for an eligible buyer returns the first name, the
   * summary kind (#169-8) and the proof createIntent needs; a right code for
   * an ineligible buyer gets the refusal — only after the code.
   */
  async verifyBuyerCode(
    shareToken: string,
    email: string,
    code: string,
  ): Promise<{ verified: true; first_name: string; summary: BuyerVerdict; buyer_token: string }> {
    const pkg = await this.sellingPackage(shareToken);
    const key = this.getTokenKey();
    const to = email.toLowerCase();
    const slot = codeSlot(key, to, shareToken);
    if (!(await this.consumeCode(key, slot, code))) {
      throw new BadRequestException({ error: 'BUYER_CODE_INVALID', message: CODE_INVALID_MESSAGE });
    }
    const account = await findBuyerAccount(this.prisma, to);
    const verdict = buyerVerdict(account, pkg.coach_id);
    const refusal = buyerRefusal(verdict);
    if (refusal) throw refusal;
    if (!account) {
      throw new BadRequestException({ error: 'BUYER_CODE_INVALID', message: CODE_INVALID_MESSAGE });
    }
    return {
      verified: true,
      first_name: firstNameOf(account.name),
      summary: verdict,
      buyer_token: mintBuyerToken(key, to, shareToken),
    };
  }

  private async sellingPackage(shareToken: string): Promise<{ coach_id: string }> {
    const pkg = await this.prisma.coachPackage.findUnique({
      where: { share_token: shareToken, coach: COACHING_COACH },
      select: { coach_id: true },
    });
    if (!pkg) {
      throw new NotFoundException({
        error: 'PACKAGE_UNAVAILABLE',
        message:
          'This plan is no longer offered. Message the coach who shared this link for the current one.',
      });
    }
    return pkg;
  }

  private async consumeCode(key: Uint8Array, slot: string, code: string): Promise<boolean> {
    try {
      const tries = await this.kvIncr(`${BUYER_TRIES_PREFIX}${slot}`);
      const codeKey = `${BUYER_CODE_PREFIX}${slot}`;
      if (tries > CODE_MAX_WRONG) {
        await this.kvDel(codeKey);
        return false;
      }
      const stored = await this.kvGet(codeKey);
      if (!stored || !sameHash(stored, hashCode(key, slot, code))) return false;
      // DEL is the single-use claim: of two racing right answers only one wins.
      if ((await this.kvDel(codeKey)) !== 1) return false;
      await this.kvDel(`${BUYER_TRIES_PREFIX}${slot}`);
      return true;
    } catch (err) {
      // Fail closed, same as the recovery single-use guard.
      this.logger.error(`buyer code check failed closed: ${describeFailure(err)}`);
      return false;
    }
  }

  private async kvSet(k: string, v: string): Promise<void> {
    if (this.redis) {
      await this.redis.set(k, v, 'EX', CODE_TTL_SECONDS);
      return;
    }
    this.codes.set(k, { v, exp: Date.now() + CODE_TTL_SECONDS * 1000 });
  }

  private async kvGet(k: string): Promise<string | null> {
    if (this.redis) return this.redis.get(k);
    const hit = this.codes.get(k);
    return hit && hit.exp > Date.now() ? hit.v : null;
  }

  private async kvDel(k: string): Promise<number> {
    if (this.redis) return Number(await this.redis.del(k));
    const hit = this.codes.get(k);
    this.codes.delete(k);
    return hit && hit.exp > Date.now() ? 1 : 0;
  }

  private async kvIncr(k: string): Promise<number> {
    if (this.redis) {
      const n = Number(await this.redis.incr(k));
      if (n === 1) await this.redis.expire(k, CODE_TTL_SECONDS);
      return n;
    }
    const hit = this.codes.get(k);
    const live = hit && hit.exp > Date.now() ? hit : undefined;
    const n = (live ? Number(live.v) : 0) + 1;
    this.codes.set(k, { v: String(n), exp: live?.exp ?? Date.now() + CODE_TTL_SECONDS * 1000 });
    return n;
  }

  private invalidTokenError(): NotFoundException {
    return new NotFoundException({
      error: 'RECOVERY_TOKEN_INVALID',
      message: 'This recovery link is no longer valid.',
    });
  }

  /**
   * Resume endpoint logic.  Given (share_token, email), look up the
   * most recent recoverable checkout and return its (id, PaymentIntent
   * id, status) so the storefront can re-attach without re-confirming
   * the form.  Returns null when nothing recoverable exists.
   */
  async resumeFromCredentials(
    shareToken: string,
    email: string,
  ): Promise<{
    guest_checkout_id: string;
    payment_intent_id: string;
    status: string;
  } | null> {
    const row = await this.prisma.guestCheckout.findFirst({
      where: {
        guest_email: email.toLowerCase(),
        status: { in: ['pending', 'paid'] },
        expires_at: { gt: new Date() },
        package: { share_token: shareToken },
      },
      orderBy: { created_at: 'desc' },
    });
    if (!row) return null;
    // Synthetic `pending_<key>` PI ids are not real Stripe intents —
    // the storefront cannot confirm against them.  Treat as no resume.
    if (row.stripe_payment_intent_id.startsWith('pending_')) return null;
    return {
      guest_checkout_id: row.id,
      payment_intent_id: row.stripe_payment_intent_id,
      status: row.status,
    };
  }

  private async mintJwt(
    shareToken: string,
    email: string,
    guestCheckoutId: string,
  ): Promise<string> {
    // A276-P1-3 — every recovery JWT gets a random jti so the verifier
    // can mark it consumed (Redis SETNX) and reject replays within the
    // 15-minute exp window.
    const jti = randomUUID();
    return new SignJWT({
      st: shareToken,
      em: email.toLowerCase(),
      gid: guestCheckoutId,
      type: RECOVERY_TYPE,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setJti(jti)
      .setIssuedAt()
      .setExpirationTime(`${RECOVERY_JWT_TTL_SECONDS}s`)
      .sign(this.getTokenKey());
  }

  private getTokenKey(): Uint8Array {
    // GUEST-ELIGIBILITY — body moved verbatim to buyer-check.ts so the
    // buyer proof (createIntent gate) signs with the same key and floor.
    return recoverySecretKey(this.config);
  }

  /**
   * The price of a checkout in the words of the pay page (payPageTerms): what
   * was kept when it started, and the second, renewing price of its package if
   * it has one. Null when there is none to read.
   */
  private priceText(
    snapshot: Record<string, unknown>,
    second: Pick<
      CoachPackage,
      'recurring_amount_cents' | 'recurring_interval' | 'recurring_interval_count'
    >,
  ): string | null {
    const { price_cents: cents, currency, billing_type, interval, interval_count } = snapshot;
    if (typeof cents !== 'number' || !(cents > 0)) return null;
    const money = (c: number) => formatMoney(c, typeof currency === 'string' ? currency : 'usd');
    if (billing_type === 'recurring') {
      if (typeof interval !== 'string') return null;
      return `${money(cents)} ${cadence(interval, Number(interval_count) || 1)}`;
    }
    if (!second.recurring_amount_cents || !second.recurring_interval) return money(cents);
    const count = second.recurring_interval_count ?? 1;
    const each = `${money(second.recurring_amount_cents)} ${cadence(second.recurring_interval, count)}`;
    return `${each}, plus ${money(cents)} once`;
  }
}
