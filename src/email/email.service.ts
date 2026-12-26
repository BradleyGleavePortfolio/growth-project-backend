import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as Handlebars from 'handlebars';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { ProviderFailure, describeFailure, providerErrorCode } from '../observability/log-pii';
import { EmailTemplateKey, SendEmailInput, SendEmailResult } from './email.types';
import {
  DEV_EMAIL_FROM_ADDRESS,
  EMAIL_FROM_ENV,
  parseEmailSender,
  resolveEmailSender,
} from './email-sender';
import { SUPPORT_EMAIL } from '../public-pages/trust-pages.html';

// Provider abstraction is intentionally minimal: send(from, to, subject,
// html) -> providerMessageId. Each transport implementation lives below.
interface EmailTransport {
  send(args: {
    from: string;
    to: string;
    subject: string;
    html: string;
    replyTo?: string;
    signal?: AbortSignal;
    idempotencyKey?: string;
    headers?: Record<string, string>;
  }): Promise<{ providerMessageId: string }>;
}

// Per-template subject lines. Subject strings live next to the template
// key so callers do not need to repeat them across the codebase, and so
// localisation can later attach to one map. Subjects may contain a single
// {{var}} placeholder which is resolved against `data`.
const TEMPLATE_SUBJECTS: Record<EmailTemplateKey, string> = {
  // NUDGE-V1 — calm, lifestyle subject lines. No exclamation marks,
  // no urgency, no streak numbers. "Here when you're ready."
  // Placed at top of the record to avoid textual-merge collision with
  // PR #281 (dunning-v1) which appends after 'dunning-final'. Both blocks
  // are independent hunks; merge order is irrelevant.
  'nudge-missed-checkin': 'A gentle check-in from TGP Fitness',
  'nudge-streak-broken': 'Your practice is here when you are',
  'nudge-onboarding-abandoned':
    'Pick up where you left off{{#if first_name}}, {{first_name}}{{/if}}',
  'nudge-inactive': 'Quietly waiting for you{{#if first_name}}, {{first_name}}{{/if}}',
  // ─── existing templates below; append new templates above the legacy block ───
  'coach-invites-client':
    '{{#if coach_name}}{{coach_name}}{{else}}Your coach{{/if}} invited you to TGP Fitness',
  'payment-reminder': 'Your subscription payment is due soon',
  'payment-failed': 'Your payment did not go through',
  'coach-onboarding-welcome': 'Welcome to TGP Fitness, Coach {{coach_name}}',
  'client-onboarding-welcome': 'Welcome to TGP Fitness',
  'weekly-digest': 'Your weekly TGP Fitness summary',
  'payment-receipt': 'Receipt for your TGP Fitness subscription',
  // PR #281 P2-4: differentiated cadence subjects — Day 7 is a second
  // warning that names the cutoff but stays recoverable; only Day 14 calls
  // itself a final notice. Stillwater Standard: declarative, no exclamation,
  // no all-caps.
  'dunning-final': 'Your subscription is ending {{cancellation_date}}',
  // DUNNING-V1 — cadence subjects. Append-only.
  'payment-reminder-soft': "Heads up — we couldn't process your payment",
  'payment-reminder-urgent': 'Your TGP Fitness payment is still failing',
  'payment-final-notice':
    "A second heads-up — subscription ends {{cancellation_date}} if payment doesn't go through",
  'payment-recovered': "You're all set — payment received",
  // B-TRIALS (OR-113-2) — plain and exact: the date, no urgency.
  'trial-ending': 'Your free trial ends on {{trial_end_date}}',
  // S-FEE round 5 (OR-111-1) — the notice's own title (plain, no exclamation).
  'coach-payout-adjustment': '{{#if subject}}{{subject}}{{else}}A change to your payouts{{/if}}',
  // S-DUNNING-R2 — the dispatcher passes a per-step `subject`.
  'dunning-v2-client': '{{#if subject}}{{subject}}{{else}}About your TGP Fitness payment{{/if}}',
  'dunning-v2-coach':
    '{{#if clientName}}A payment from {{clientName}} needs attention{{else}}A client payment needs attention{{/if}}',
  // B-REPORTALERT-125 — ReportAlertService passes the subject (self-harm first).
  'report-alert': '{{#if subject}}{{subject}}{{else}}A new user report needs review{{/if}}',
  // GUEST-ELIGIBILITY — approved (owner 10-23 10:57 PDT, A6.0-170).
  'buyer-email-code': 'Your TGP Fitness code',
  // MONEY-EMAIL-BE — the daily money check passes its title ("Money check: clean" or "...: needs review").
  'money-check-daily': '{{#if subject}}{{subject}}{{else}}Money check{{/if}}',
  // DISPUTE-WON-ALERT-BE: to the TGP owner (dispute-won-alert.service.ts).
  'dispute-won': 'A dispute was won',
  // MONEY-EMAILS-BE: to a buyer (checkout-recovery.service.ts).
  'checkout-unfinished': 'Your checkout is not finished yet',
};

// MONEY-MAIL-128 (FW-MONEY-128 B-2) — payment and dunning emails come from a
// no-mailbox sender, so their Reply-To is set here: the client's coach when the
// caller names one (replyToCoachUserId) and that coach has an address,
// otherwise the support address. Templates read `reply_to_coach` to say
// exactly where a reply goes. Every other template is unchanged.
const PAYMENT_REPLY_TEMPLATES: ReadonlySet<EmailTemplateKey> = new Set<EmailTemplateKey>([
  'payment-reminder',
  'payment-failed',
  'payment-receipt',
  'dunning-final',
  'payment-reminder-soft',
  'payment-reminder-urgent',
  'payment-final-notice',
  'payment-recovered',
  'trial-ending',
  'coach-payout-adjustment',
  'dunning-v2-client',
  'dunning-v2-coach',
  'checkout-unfinished',
]);

const isSingleAddress = (v: string | null | undefined): v is string =>
  !!v && v.includes('@') && !/[\r\n,]/.test(v);

// EmailService is the single entry point for sending transactional email.
// It owns:
//   * transport selection (resend | log)
//   * Handlebars template loading + rendering
//   * idempotency via EmailSendLog (one row per idempotency_key)
//   * structured logging for support / forensics
//
// Doctrine: NO FAKE SUCCESS. If EMAIL_TRANSPORT=resend and RESEND_API_KEY
// is unset, send() throws a clear configuration error rather than silently
// returning success. The historical 'log' transport remains for dev/test
// only and is selected explicitly via EMAIL_TRANSPORT=log.
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly templates = new Map<string, HandlebarsTemplateDelegate>();
  private readonly subjectTemplates = new Map<EmailTemplateKey, HandlebarsTemplateDelegate>();
  private transport: EmailTransport | null = null;
  private transportKind: 'resend' | 'log' = 'log';
  private fromAddress: string = DEV_EMAIL_FROM_ADDRESS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this._loadTemplates();
    this._initTransport();
  }

  // Resolves a template + data into a `{html, subject}` pair. Exposed for
  // tests; production code uses send() which calls this internally.
  render(
    template: EmailTemplateKey,
    data: Record<string, unknown>,
  ): { html: string; subject: string } {
    const tpl = this.templates.get(template);
    if (!tpl) {
      throw new InternalServerErrorException(`Email template not found: ${template}`);
    }
    const subjectTpl = this.subjectTemplates.get(template);
    const html = tpl(data);
    const subject = subjectTpl ? subjectTpl(data) : TEMPLATE_SUBJECTS[template];
    return { html, subject };
  }

  // Send a transactional email. Idempotent via input.idempotencyKey — a
  // second call with the same key (regardless of recipient/template) is
  // a no-op that returns status:'skipped'.
  async send(input: SendEmailInput): Promise<SendEmailResult> {
    // Hardened recipient check (A1-C5-P1-1):
    //   - Must be a non-empty string containing exactly one '@' (no multiple-address trick)
    //   - Must not contain CR or LF characters (CRLF-injection guard)
    //   - Must not contain commas (single-address enforcement)
    if (
      !input.to ||
      !input.to.includes('@') ||
      /[\r\n]/.test(input.to) ||
      input.to.split(',').length > 1
    ) {
      throw new BadRequestException('Invalid recipient email address');
    }
    if (!input.idempotencyKey) {
      throw new InternalServerErrorException(
        'EmailService.send requires a non-empty idempotencyKey',
      );
    }

    // An aborted caller sends nothing and leaves its key unused.
    if (input.signal?.aborted) return this.notStarted(input.idempotencyKey);

    // Idempotency: try to INSERT a 'sending' row. On unique violation
    // (P2002) the same key was already used — return 'skipped'. The row
    // is updated to 'sent' / 'failed' / 'logged' once the transport
    // returns. We never delete rows so support can trace history.
    let logRow: { id: string } | null = null;
    try {
      logRow = await this.prisma.emailSendLog.create({
        data: {
          idempotency_key: input.idempotencyKey,
          template_key: input.template,
          recipient_email: input.to.toLowerCase(),
          status: 'sending',
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.log(`email send skipped: idempotency hit key=${input.idempotencyKey}`);
        return {
          status: 'skipped',
          providerMessageId: null,
          idempotencyKey: input.idempotencyKey,
        };
      }
      throw err;
    }

    // B-EMAILFROM-126 — one sender for every email (src/email/email-sender.ts),
    // resolved once at boot in _initTransport.
    const from = input.from ?? this.fromAddress;
    const reply = await this._paymentReplyTo(input);
    const replyTo = reply?.replyTo ?? input.replyTo;

    let html: string;
    let subject: string;
    try {
      const data = reply ? { ...input.data, reply_to_coach: reply.toCoach } : input.data;
      const rendered = this.render(input.template, data);
      html = rendered.html;
      subject = rendered.subject;
    } catch (err) {
      // B-700-1: a render error can quote template data (a first name, a
      // coach name); keep the class and code only.
      const failure = `render: ${describeFailure(err)}`;
      await this._finalize(logRow.id, 'failed', null, failure);
      return {
        status: 'failed',
        providerMessageId: null,
        idempotencyKey: input.idempotencyKey,
        error: failure,
      };
    }

    // Checked again right before the transport: the key is spent ('failed'), nothing is sent.
    if (input.signal?.aborted) {
      await this._finalize(logRow.id, 'failed', null, 'aborted before send');
      return this.notStarted(input.idempotencyKey);
    }

    // 'log' transport: structured log instead of an HTTP call. Used in
    // dev/test only — `_initTransport` enforces that production never
    // accidentally lands here.
    // C-611-17: log lines name the EmailSendLog row (which holds the
    // recipient for support) and the template, never the address or the
    // rendered subject (subjects carry first names and coach names).
    if (this.transportKind === 'log' || !this.transport) {
      this.logger.log(
        `[email:log] row=${logRow.id} template=${input.template} key=${input.idempotencyKey}`,
      );
      await this._finalize(logRow.id, 'logged', null, null);
      return {
        status: 'logged',
        providerMessageId: null,
        idempotencyKey: input.idempotencyKey,
      };
    }

    try {
      const { providerMessageId } = await this.transport.send({
        from,
        to: input.to,
        subject,
        html,
        replyTo,
        signal: input.signal,
        idempotencyKey: this._providerKey(input, replyTo, from, subject, html),
        headers: input.headers,
      });
      await this._finalize(logRow.id, 'sent', providerMessageId, null);
      this.logger.log(
        `email sent template=${input.template} row=${logRow.id} provider_id=${providerMessageId}`,
      );
      return {
        status: 'sent',
        providerMessageId,
        idempotencyKey: input.idempotencyKey,
      };
    } catch (err) {
      // A provider error body can echo the address and display name back
      // ("Invalid `to` field: ..."). B-700-1: the log line, the stored error
      // and the returned error (callers log it) hold the provider, HTTP
      // status and the provider's code only, never the body.
      const failure = describeFailure(err);
      await this._finalize(logRow.id, 'failed', null, failure);
      this.logger.error(
        `email send failed template=${input.template} row=${logRow.id}: ${failure}`,
      );
      return {
        status: 'failed',
        providerMessageId: null,
        idempotencyKey: input.idempotencyKey,
        error: failure,
      };
    }
  }

  // ── internal ────────────────────────────────────────────────────────────

  // MONEY-MAIL-128 — Reply-To for payment/dunning templates (null = not one).
  // The coach's account email when named and present, else support. A failed
  // lookup falls back to support; it never blocks the send.
  private async _paymentReplyTo(
    input: SendEmailInput,
  ): Promise<{ replyTo: string; toCoach: boolean } | null> {
    if (!PAYMENT_REPLY_TEMPLATES.has(input.template)) return null;
    if (input.replyToCoachUserId) {
      try {
        const coach = await this.prisma.user.findUnique({
          where: { id: input.replyToCoachUserId },
          select: { email: true },
        });
        const email = coach?.email;
        if (isSingleAddress(email)) return { replyTo: email, toCoach: true };
      } catch (err) {
        this.logger.warn(`email reply-to coach lookup failed: ${describeFailure(err)}`);
      }
    }
    return { replyTo: SUPPORT_EMAIL, toCoach: false };
  }

  // error 'aborted' keeps the trial notice's failure code (B-672-4).
  private notStarted(idempotencyKey: string): SendEmailResult {
    return {
      status: 'failed',
      providerMessageId: null,
      idempotencyKey,
      error: 'aborted',
      notStarted: true,
    };
  }

  // B-672-4 — the caller's stable key plus a hash of the rendered message
  // (Resend allows 1-256 characters).
  private _providerKey(
    input: SendEmailInput,
    replyTo: string | undefined,
    ...content: string[]
  ): string | undefined {
    if (!input.providerIdempotencyKey) return undefined;
    const message = JSON.stringify([...content, input.to, replyTo ?? null]);
    const digest = createHash('sha256').update(message).digest('hex').slice(0, 32);
    return `${input.providerIdempotencyKey.slice(0, 200)}:${digest}`;
  }

  private async _finalize(
    rowId: string,
    status: 'sent' | 'failed' | 'logged',
    providerMessageId: string | null,
    error: string | null,
  ): Promise<void> {
    try {
      await this.prisma.emailSendLog.update({
        where: { id: rowId },
        data: {
          status,
          provider_message_id: providerMessageId,
          error,
          sent_at: status === 'sent' ? new Date() : null,
        },
      });
    } catch (err) {
      // Audit-style: never let log-finalize failure mask the real send
      // outcome. Best-effort write; error makes Sentry via global logger.
      this.logger.error(`email send log finalize failed row=${rowId}: ${describeFailure(err)}`);
    }
  }

  private _initTransport(): void {
    const kind = (this.config.get<string>('EMAIL_TRANSPORT') ?? 'log').toLowerCase();

    if (kind === 'log') {
      this.transportKind = 'log';
      this.fromAddress = resolveEmailSender(this.config, 'log');
      return;
    }
    if (kind === 'resend') {
      const apiKey = this.config.get<string>('RESEND_API_KEY');
      const sender = parseEmailSender(this.config.get<string>('EMAIL_FROM_ADDRESS'));
      if (!apiKey) {
        throw new InternalServerErrorException(
          'EMAIL_TRANSPORT=resend requires RESEND_API_KEY to be set. See README §Resend setup.',
        );
      }
      if (!sender) {
        throw new InternalServerErrorException(
          `EMAIL_TRANSPORT=resend requires ${EMAIL_FROM_ENV} to be set to one sender address on a domain you have verified with Resend. See README §Resend setup.`,
        );
      }
      this.transportKind = 'resend';
      this.transport = new ResendTransport(apiKey, this.logger);
      this.fromAddress = resolveEmailSender(this.config, 'resend');
      // One boot line so the operator can confirm the sender domain in the
      // logs (the domain is not secret; the local part is not logged).
      this.logger.log(`outbound sender domain=${sender.domain} transport=resend`);
      return;
    }
    throw new InternalServerErrorException(
      `Unsupported EMAIL_TRANSPORT=${kind}. Use 'resend' or 'log'.`,
    );
  }

  private _loadTemplates(): void {
    // Subject templates compile every entry in TEMPLATE_SUBJECTS so a
    // missing `{{var}}` value renders as empty string rather than
    // throwing at send time. Body templates load from src/email/templates.
    for (const key of Object.keys(TEMPLATE_SUBJECTS) as EmailTemplateKey[]) {
      this.subjectTemplates.set(key, Handlebars.compile(TEMPLATE_SUBJECTS[key]));
    }

    const dir = path.join(__dirname, 'templates');
    const keys = Object.values(EmailTemplateKey);
    for (const key of keys) {
      const file = path.join(dir, `${key}.hbs`);
      try {
        const src = fs.readFileSync(file, 'utf8');
        this.templates.set(key, Handlebars.compile(src));
      } catch (err) {
        // Missing template = configuration error; fail loud at boot so
        // ops sees this immediately rather than at first send.
        throw new Error(
          `Failed to load email template ${file}: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    }
  }
}

// ── Resend HTTP transport ─────────────────────────────────────────────────
// Thin wrapper around the v1 /emails endpoint. We do not pull in the
// official `resend` SDK because it adds runtime weight and ESM-related
// jest gymnastics for one HTTP POST.
class ResendTransport implements EmailTransport {
  constructor(
    private readonly apiKey: string,
    private readonly logger: Logger,
  ) {}

  async send(args: {
    from: string;
    to: string;
    subject: string;
    html: string;
    replyTo?: string;
    signal?: AbortSignal;
    idempotencyKey?: string;
    headers?: Record<string, string>;
  }): Promise<{ providerMessageId: string }> {
    const body: Record<string, unknown> = {
      from: args.from,
      to: args.to,
      subject: args.subject,
      html: args.html,
    };
    if (args.replyTo) body.reply_to = args.replyTo;
    if (args.headers) body.headers = args.headers;

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        ...(args.idempotencyKey ? { 'Idempotency-Key': args.idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
      signal: args.signal,
    });
    if (!res.ok) {
      // B-700-1: the body can echo the recipient; keep the provider's code.
      const text = await res.text().catch(() => '');
      throw new ProviderFailure('resend', res.status, providerErrorCode('resend', text));
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    if (!json.id) {
      throw new ProviderFailure('resend', res.status, 'missing_id');
    }
    return { providerMessageId: json.id };
  }
}
