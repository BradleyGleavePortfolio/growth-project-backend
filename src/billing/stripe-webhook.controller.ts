import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { BillingService } from './billing.service';
import {
  StripeSignatureError,
  resolveStripeWebhookSecrets,
  verifyStripeSignature,
} from './stripe-signature';

// Must match the version the server pins in src/connect/stripe-connect-api.service.ts.
const ACCEPTED_STRIPE_API_FAMILY = { name: 'acacia', firstVersion: '2024-09-30' } as const;

const STRIPE_API_VERSION_SHAPE =
  /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:\.([a-z]+))?$/;

// accepted: the acacia family. old: a dated version with no family, older
// than acacia (Stripe's naming before 2024-09-30), taken with a warning so a
// destination still on it keeps working. refused: any other family, a dated
// version from 2024-09-30 on with no family, or a malformed string.
function stripeApiVersionVerdict(version: string): 'accepted' | 'old' | 'refused' {
  const match = STRIPE_API_VERSION_SHAPE.exec(version);
  if (!match) return 'refused';
  const [, date, family] = match;
  const accepted = ACCEPTED_STRIPE_API_FAMILY;
  if (family !== undefined) return family === accepted.name ? 'accepted' : 'refused';
  return date < accepted.firstVersion ? 'old' : 'refused';
}

// A short quoted value for a log line (the event body is never logged): any
// type is cut to 64 characters, and a value with no text form (a signed body
// can hold an object whose toString is not a function) is named by its type,
// so the line never throws and never runs long (LS-1316-1 N2).
function logValue(value: unknown): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    text = `[${Array.isArray(value) ? 'array' : typeof value}]`;
  }
  return JSON.stringify(text.slice(0, 64));
}

// POST /v1/webhooks/stripe — receives Stripe webhook events.
//
// The endpoint is @Public() because Stripe is not a Supabase user. Security
// comes from HMAC signature verification: a request without a valid
// `stripe-signature` header for the configured STRIPE_WEBHOOK_SECRET is
// rejected with 400.
//
// We require the raw request body for signature verification. Stripe signs
// the exact byte sequence of the HTTP body, so any re-serialization path is
// unsafe — a different key order or whitespace would silently fail
// verification and, worse, could let a request with an unverifiable body
// reach the handler if a fallback existed. There is no fallback: if
// `req.rawBody` is missing we reject with 400 and the operator must wire
// `app.use(express.raw(...))` (or NestJS `RawBodyMiddleware`) on the
// webhook route in `main.ts`.
//
// If `STRIPE_WEBHOOK_SECRET` is unset we reject every request — better to
// fail loudly than to silently accept unsigned events. To allow local
// development without Stripe, leave the route unmounted by not setting any
// of the `STRIPE_*` env vars; the controller is registered unconditionally
// and the missing-secret check inside the handler will return 400.
@ApiTags('webhooks')
@Controller('v1/webhooks')
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(private billing: BillingService) {}

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 500 } })
  @Post('stripe')
  @HttpCode(HttpStatus.OK)
  async stripe(@Req() req: Request, @Headers('stripe-signature') signature: string) {
    // Dual-secret support: STRIPE_WEBHOOK_SECRET is the steady-state secret;
    // STRIPE_WEBHOOK_SECRET_NEXT is the incoming secret during a zero-
    // downtime rotation. A signature is accepted if it verifies under any
    // configured secret. See docs/stripe-setup.md for the rotation runbook.
    const secrets = resolveStripeWebhookSecrets();
    if (secrets.length === 0) {
      // Mirror Stripe's error shape: 400 means "do not retry". A misconfigured
      // server should not loop the dead-letter queue.
      throw new BadRequestException('Stripe webhook secret not configured');
    }
    // The raw body is the only signature source we trust. main.ts wires
    // body-parser with `verify` so `req.rawBody` is set as a Buffer; if it
    // is missing the route is misconfigured (raw-body middleware not wired)
    // and we refuse the event with 400 rather than try to reconstruct the
    // signed bytes from parsed JSON.
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!Buffer.isBuffer(rawBody)) {
      this.logger.error(
        'Stripe webhook received without rawBody. Verify express.raw() middleware is wired for /v1/webhooks/stripe in main.ts.',
      );
      throw new BadRequestException('Stripe webhook raw body unavailable');
    }
    const raw = rawBody.toString('utf8');

    try {
      verifyStripeSignature({
        payload: raw,
        signatureHeader: signature ?? '',
        secrets,
      });
    } catch (err) {
      if (err instanceof StripeSignatureError) {
        throw new BadRequestException(`Stripe signature: ${err.message}`);
      }
      throw err;
    }

    let event: { id?: string; type?: string; api_version?: unknown; data?: { object?: unknown } };
    try {
      event = JSON.parse(raw);
    } catch {
      throw new BadRequestException('Invalid JSON');
    }
    if (!event?.id || !event?.type || !event?.data) {
      throw new BadRequestException('Malformed Stripe event');
    }

    // STRIPE-WEBHOOK-GUARD-BE (OR-1221-G1): a Stripe destination renders each
    // event in its own API version. An event of another family is refused
    // here, before handleEvent writes its dedup row, so it is never claimed
    // silently. It does not come back by itself: a destination's version is
    // set only when it is created (docs.stripe.com/upgrades), so a fix is a
    // new destination with its own signing secret; Stripe's retries go to the
    // old destination in its old version and are refused again; and once the
    // old one is disabled Stripe does not re-send events that got a 400
    // (docs.stripe.com/webhooks/versioning). Refused events come back only by
    // a rollback of this check inside Stripe's retry window or a manual
    // resend from the Dashboard.
    if (typeof event.api_version === 'string') {
      const verdict = stripeApiVersionVerdict(event.api_version);
      const fields = `version=${logValue(event.api_version)} type=${logValue(event.type)}`;
      if (verdict === 'refused') {
        this.logger.error(`stripe_webhook_api_version_refused ${fields}`);
        throw new BadRequestException('Stripe event API version not accepted');
      }
      if (verdict === 'old') this.logger.warn(`stripe_webhook_api_version_old ${fields}`);
    }

    const result = await this.billing.handleEvent(
      event as Parameters<BillingService['handleEvent']>[0],
    );
    return result;
  }
}
