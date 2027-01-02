import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import * as Handlebars from 'handlebars';
import { PrismaService } from '../prisma.service';
import { ConsentScope, ConsentService } from '../consent/consent.service';
import { coachSharingCheck } from '../consent/coach-sharing-gate';
import { countedThreadsOf } from '../common/count-rule';
import { NotificationsService } from './notifications.service';
import { NotificationKind } from './notification-kind';
import { ProviderFailure, describeFailure, providerErrorCode } from '../observability/log-pii';
import {
  EMAIL_SENDER_NAME,
  EmailSenderConfigError,
  parseEmailSender,
  resolveEmailSender,
} from '../email/email-sender';
import { digestLinksFor, type DigestLinks } from './digest-links';
import {
  DIGEST_WINDOW_DAYS,
  checkInDaysInWindow,
  checkInStreaks,
  digestWeightUnit,
  digestWindow,
  formatWeight,
  formatWeightChange,
} from './digest-stats';
import { resolveRecipientTimeZone } from './recipient-timezone';
import { clientWeek } from '../coach/client-week';
import { WEIGH_INS_NEWEST_FIRST, WEIGH_INS_OLDEST_FIRST } from '../weight/weight-order';

// Handlebars helper: {{gt a b}} — used in templates for conditional plural.
Handlebars.registerHelper('gt', (a: number, b: number) => a > b);
Handlebars.registerHelper('eq', (a: unknown, b: unknown) => a === b);

/**
 * DigestService — compiles and sends daily and weekly email digests.
 *
 * Two sender roles:
 *   CLIENT  — receives a summary of their own check-in streak, weight
 *             progress, and upcoming week focus. Digest content NEVER
 *             includes another user's PII.
 *   COACH   — receives a roster snapshot: counts, clients needing attention,
 *             and a "wins this week" list. Client names are display names
 *             only; raw weight, income, and financial data are never included.
 *
 * Idempotency: before every send, DigestService calls
 * NotificationsService.claimDigestWindow. If the window is already claimed
 * the send is skipped. This prevents duplicate emails on cron re-runs.
 *
 * Transport: uses the EMAIL_TRANSPORT configured in the environment.
 * Supported transports: 'resend' (default), 'sendgrid', 'postmark', 'log'
 * (dev/test). When the transport credentials are absent the send is logged
 * and skipped — no throw, so the cron continues for other users.
 */
@Injectable()
export class DigestService {
  private readonly logger = new Logger(DigestService.name);
  private readonly templates = new Map<string, HandlebarsTemplateDelegate>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    // Not @Optional (ConsentModule is @Global); only positional unit tests omit it.
    private readonly consent?: ConsentService,
  ) {
    this._loadTemplates();
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Send the daily client digest to all active clients whose prefs allow it.
   * Called by DigestScheduler at CLIENT_DAILY_CRON (default 07:00 UTC).
   *
   * CF-NOTIF-DIGEST-128 (owner default): the client DAILY digest is off unless
   * EMAIL_DIGEST_CLIENT_DAILY_ENABLED is 'on'. The weekly client digest and
   * both coach digests are unchanged.
   */
  async sendClientDailyDigests(): Promise<void> {
    if (!this._digestEnabled('EMAIL_DIGEST_CLIENT_ENABLED')) return;
    const daily = this.config.get<string>('EMAIL_DIGEST_CLIENT_DAILY_ENABLED');
    if ((daily ?? '').trim().toLowerCase() !== 'on') {
      this.logger.debug('client daily digest off (EMAIL_DIGEST_CLIENT_DAILY_ENABLED is not on)');
      return;
    }

    const windowDate = this._todayIso();
    const clients = await this._activeClientsWithEmailDigest();

    this.logger.log(`client daily digest: ${clients.length} eligible users, window=${windowDate}`);

    for (const client of clients) {
      await this._sendClientDigest(client, 'client_daily', windowDate, 'daily');
    }
  }

  /**
   * Send the daily coach digest to all coaches whose prefs allow it.
   * Called by DigestScheduler at COACH_DAILY_CRON (default 06:00 UTC).
   */
  async sendCoachDailyDigests(): Promise<void> {
    if (!this._digestEnabled('EMAIL_DIGEST_COACH_ENABLED')) return;

    const windowDate = this._todayIso();
    const coaches = await this._activeCoachesWithEmailDigest();

    this.logger.log(`coach daily digest: ${coaches.length} eligible coaches, window=${windowDate}`);

    for (const coach of coaches) {
      await this._sendCoachDigest(coach, 'coach_daily', windowDate, 'daily');
    }
  }

  /**
   * Send weekly summaries (Sunday 08:00 UTC by default).
   * Sends both client and coach weekly digests in the same cron window.
   */
  async sendWeeklyDigests(): Promise<void> {
    const windowDate = this._thisWeekIso();

    if (this._digestEnabled('EMAIL_DIGEST_CLIENT_ENABLED')) {
      const clients = await this._activeClientsWithEmailDigest();
      this.logger.log(
        `client weekly digest: ${clients.length} eligible users, window=${windowDate}`,
      );
      for (const client of clients) {
        await this._sendClientDigest(client, 'weekly_client', windowDate, 'weekly');
      }
    }

    if (this._digestEnabled('EMAIL_DIGEST_COACH_ENABLED')) {
      const coaches = await this._activeCoachesWithEmailDigest();
      this.logger.log(
        `coach weekly digest: ${coaches.length} eligible coaches, window=${windowDate}`,
      );
      for (const coach of coaches) {
        await this._sendCoachDigest(coach, 'weekly_coach', windowDate, 'weekly');
      }
    }
  }

  // ── Private: per-user send helpers ───────────────────────────────────────

  private async _sendClientDigest(
    client: { id: string; email: string; name: string },
    digestKind: string,
    windowDate: string,
    type: 'daily' | 'weekly',
  ): Promise<void> {
    const logId = await this.notifications.claimDigestWindow(client.id, digestKind, windowDate);
    if (!logId) {
      this.logger.debug(
        `client digest already sent: user=${client.id} kind=${digestKind} window=${windowDate}`,
      );
      return;
    }

    try {
      const data = await this._buildClientDigestData(client.id, type);
      const templateKey = type === 'weekly' ? 'digest-client-weekly' : 'digest-client';
      // Only the weekly data carries weekStats (the daily shape types it as undefined).
      const consistencyPct = data.weekStats?.consistencyPct ?? 0;
      const subject =
        type === 'weekly'
          ? `Your week in numbers — ${consistencyPct}% check-in consistency`
          : `Your daily summary — ${data.date}`;

      // B-DIGEST-127: links go to routes this backend serves (never APP_URL).
      const links = this._links(client.id);
      await this._send(
        client.id,
        client.email,
        subject,
        templateKey,
        {
          ...data,
          openAppUrl: links.openAppUrl,
          unsubscribeUrl: links.unsubscribeUrl,
          currentYear: new Date().getFullYear().toString(),
        },
        links.headers,
      );

      // CF-NOTIF-DIGEST-128 (FW-NOTIF U6): no inbox row for a client digest.
      // The "has been sent to <email>" row left the bell at 1 after every
      // send; NotificationDigestLog already records the send.
      await this.notifications.markDigestSent(logId);
    } catch (err) {
      // Any step can fail with text that holds the address, the name or the
      // digest body (a provider body, an ORM error quoting the notification
      // body above). B-700-1: store and log the class and code only.
      const failure = describeFailure(err);
      await this.notifications.markDigestFailed(logId, failure);
      this.logger.error(`client digest failed: user=${client.id} kind=${digestKind}: ${failure}`);
    }
  }

  private async _sendCoachDigest(
    coach: { id: string; email: string; name: string },
    digestKind: string,
    windowDate: string,
    type: 'daily' | 'weekly',
  ): Promise<void> {
    const logId = await this.notifications.claimDigestWindow(coach.id, digestKind, windowDate);
    if (!logId) {
      this.logger.debug(
        `coach digest already sent: user=${coach.id} kind=${digestKind} window=${windowDate}`,
      );
      return;
    }

    try {
      const data = await this._buildCoachDigestData(coach.id, type);
      const templateKey = type === 'weekly' ? 'digest-coach-weekly' : 'digest-coach';
      const needCount =
        type === 'weekly'
          ? (data.needingAttention?.length ?? 0)
          : (data.rosterStats?.needingReview ?? 0);

      const subject =
        type === 'weekly'
          ? needCount > 0
            ? `${needCount} client${needCount !== 1 ? 's' : ''} need check-in this week — your weekly summary`
            : `Your weekly coach summary — ${data.date}`
          : needCount > 0
            ? `${needCount} client${needCount !== 1 ? 's' : ''} need review today — ${data.date}`
            : `Your coach summary — ${data.date}`;

      // B-DIGEST-127: links go to routes this backend serves (never CONSOLE_URL).
      const links = this._links(coach.id);
      await this._send(
        coach.id,
        coach.email,
        subject,
        templateKey,
        {
          ...data,
          openAppUrl: links.openAppUrl,
          unsubscribeUrl: links.unsubscribeUrl,
          currentYear: new Date().getFullYear().toString(),
        },
        links.headers,
      );

      await this.notifications.createNotification({
        user_id: coach.id,
        kind: NotificationKind.COACH_DIGEST,
        body:
          type === 'weekly'
            ? `Your weekly coach summary has been sent to ${coach.email}.`
            : `Your coach daily summary has been sent to ${coach.email}.`,
        channel: 'email',
      });

      await this.notifications.markDigestSent(logId);
    } catch (err) {
      // Any step can fail with text that holds the address, the name or the
      // digest body (a provider body, an ORM error quoting the notification
      // body above). B-700-1: store and log the class and code only.
      const failure = describeFailure(err);
      await this.notifications.markDigestFailed(logId, failure);
      this.logger.error(`coach digest failed: user=${coach.id} kind=${digestKind}: ${failure}`);
    }
  }

  // ── Private: data builders ────────────────────────────────────────────────

  // CF-NOTIF-DIGEST-128 (FW-NOTIF U6): every number is the client's own and
  // true. The window is the seven complete days before the send day (never "8
  // of 7"); streaks are consecutive days, and the best streak is the longest
  // run on record (it was the 7-day count twice); weight is shown in the
  // profile's unit, and the weekly change runs from the first to the last
  // weigh-in of the window (it was the first two).
  private async _buildClientDigestData(
    userId: string,
    type: 'daily' | 'weekly',
    now: Date = new Date(),
  ) {
    const { start, end } = digestWindow(now);

    const checkIns = await this.prisma.checkIn.findMany({
      where: { user_id: userId },
      select: { date: true },
      orderBy: { date: 'desc' },
    });
    const dates = checkIns.map((c) => c.date);
    const checkinsCount = checkInDaysInWindow(dates, start, end);
    const streaks = checkInStreaks(dates, now);

    // Coach name (privacy: display name only — never full name without opt-in).
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { coach: { select: { name: true } }, profile: { select: { weight_unit: true } } },
    });
    const coachName = user?.coach?.name
      ? user.coach.name.split(' ')[0] // First name only for privacy
      : null;
    const unit = digestWeightUnit(user?.profile?.weight_unit);

    if (type === 'weekly') {
      const weighIns = await this.prisma.weightLog.findMany({
        where: { user_id: userId, date: { gte: start, lt: end } },
        select: { weight_lbs: true },
        orderBy: WEIGH_INS_OLDEST_FIRST,
      });
      return {
        // The header reads "week ending <date>": the last day counted (noon
        // UTC of that day, so the server's zone cannot move the date).
        date: this._formatDate(new Date(end.getTime() - 12 * 60 * 60 * 1000)),
        coachName,
        weekStats: {
          checkinsCount,
          consistencyPct: Math.round((checkinsCount / DIGEST_WINDOW_DAYS) * 100),
          workoutsCount: await this.prisma.workoutSession.count({
            where: { user_id: userId, date: { gte: start, lt: end } },
          }),
          weightDelta: formatWeightChange(
            weighIns.map((w) => w.weight_lbs),
            unit,
          ),
        },
        streaks,
      };
    }

    const latestWeight = await this.prisma.weightLog.findFirst({
      where: { user_id: userId },
      select: { weight_lbs: true },
      orderBy: WEIGH_INS_NEWEST_FIRST,
    });
    return {
      date: this._formatDate(now),
      checkins: [
        {
          label: 'Check-ins in the last 7 days',
          value: `${checkinsCount} of ${DIGEST_WINDOW_DAYS}`,
        },
        {
          label: 'Current check-in streak',
          value: `${streaks.current} day${streaks.current !== 1 ? 's' : ''}`,
        },
      ],
      weightMetrics: latestWeight
        ? [{ label: 'Last logged weight', value: formatWeight(latestWeight.weight_lbs, unit) }]
        : [],
      coachName,
    };
  }

  private async _buildCoachDigestData(coachId: string, _type: 'daily' | 'weekly') {
    // EVENING: the coach's own day. The daily run is at 06:00 UTC, in the evening in America.
    const zone = await resolveRecipientTimeZone(this.prisma, coachId);
    const today = new Date(clientWeek(new Date(), zone ?? 'America/Los_Angeles').today);
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(today.getDate() - 7);

    // Roster.
    const clients = await this.prisma.user.findMany({
      where: { coach_id: coachId, deleted_at: null, archived_at: null },
      select: { id: true, name: true },
    });
    const activeCount = clients.length;

    // Check-in numbers cover only the clients this coach coaches now (not the
    // coach stamped on each check-in) who share "Check-ins and habits".
    const sharing = await coachSharingCheck(this.consent, this.prisma, coachId);
    const sharedIds = await sharing(
      ConsentScope.FITNESS_HABITS_PROGRESS,
      clients.map((c) => c.id),
    );
    const shared = { user_id: { in: sharedIds } };

    // Check-ins today.
    const checkinsToday = await this.prisma.checkIn.count({
      where: { ...shared, date: today },
    });

    // Clients with no check-in in last 3 days.
    const threeDaysAgo = new Date(today);
    threeDaysAgo.setDate(today.getDate() - 3);
    const checkedInRecently = await this.prisma.checkIn.findMany({
      where: { ...shared, date: { gte: threeDaysAgo } },
      select: { user_id: true },
      distinct: ['user_id'],
    });
    const recentIds = new Set(checkedInRecently.map((c) => c.user_id));
    const missedClients = clients.filter((c) => sharedIds.includes(c.id) && !recentIds.has(c.id));

    // Privacy: coach sees display name (first name only) + reason.
    const needingReview = missedClients.length;
    const alertClients = missedClients.slice(0, 10).map((c) => ({
      displayName: c.name.split(' ')[0], // First name only
      reason: 'No check-in in 3+ days',
    }));

    // Unread messages, through the count rule (common/count-rule.ts): threads
    // whose client is still this coach's (owner 4), in no block with the coach
    // either way, and no deleted message (COUNT-DELETED-BE).
    const unreadMessages = await this.prisma.coachMessage.count({
      where: {
        ...countedThreadsOf(coachId),
        sender_id: { not: coachId },
        read_at: null,
      },
    });

    // Weekly stats: the seven whole days before the coach's own, as in a client's digest. That day is left out: in
    // Hawaii it is nearly over when the mail goes out, and made eight days of seven.
    const weeklyCheckinsCount =
      _type === 'weekly'
        ? await this.prisma.checkIn.count({
            where: { ...shared, date: { gte: sevenDaysAgo, lt: today } },
          })
        : 0;

    const avgConsistencyPct =
      sharedIds.length > 0 && _type === 'weekly'
        ? Math.round((weeklyCheckinsCount / (sharedIds.length * 7)) * 100)
        : 0;

    const needCheckin = _type === 'weekly' ? missedClients.length : 0;

    return {
      date: this._formatDate(today),
      rosterStats: {
        activeCount,
        checkinsToday,
        needingReview,
        unreadMessages,
        weeklyCheckinsCount,
        avgConsistencyPct,
        needCheckin,
      },
      alertClients,
      needingAttention: _type === 'weekly' ? alertClients : undefined,
      recentWins: [], // Future: pull from CoachAlert / milestone events
      topPerformers: [], // Future: derive from check-in consistency
    };
  }

  // ── Private: eligibility queries ─────────────────────────────────────────

  // B-DIGEST-127: system accounts never get a digest. The seeded platform
  // account (migration 20261215000100, the contracts system coach) is marked
  // by owning the platform waiver template (ContractTemplate.is_platform);
  // there is no other system marker on User.
  private static readonly NOT_SYSTEM_ACCOUNT = {
    contract_templates: { none: { is_platform: true } },
  } as const;

  private async _activeClientsWithEmailDigest() {
    // Active = not archived, not deleted, email confirmed.
    // Prefs check: digest_email is either null (unset → default true) or true.
    const users = await this.prisma.user.findMany({
      where: {
        role: 'student',
        deleted_at: null,
        archived_at: null,
        ...DigestService.NOT_SYSTEM_ACCOUNT,
        OR: [
          { notification_prefs: null },
          { notification_prefs: { muted: false, digest_email: true } },
        ],
      },
      select: { id: true, email: true, name: true },
    });
    return users;
  }

  private async _activeCoachesWithEmailDigest() {
    const users = await this.prisma.user.findMany({
      where: {
        role: 'coach',
        deleted_at: null,
        archived_at: null,
        ...DigestService.NOT_SYSTEM_ACCOUNT,
        OR: [
          { notification_prefs: null },
          { notification_prefs: { muted: false, digest_email: true } },
        ],
      },
      select: { id: true, email: true, name: true },
    });
    return users;
  }

  // ── Private: email send ───────────────────────────────────────────────────

  // C-611-17: `userId` is what the log line names; the address goes to the
  // provider only.
  private async _send(
    userId: string,
    to: string,
    subject: string,
    templateKey: string,
    data: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<void> {
    const html = this._render(templateKey, data);
    const transport = this.config.get<string>('EMAIL_TRANSPORT') ?? 'log';
    const live = transport === 'resend' || transport === 'sendgrid' || transport === 'postmark';
    // B-EMAILFROM-126 — the shared sender; a live transport with no valid
    // EMAIL_FROM_ADDRESS fails closed (the digest row records
    // EmailSenderConfigError) instead of sending from an unverified domain.
    let from: string;
    try {
      from = resolveEmailSender(this.config, live ? transport : 'log');
    } catch (err) {
      if (err instanceof EmailSenderConfigError) {
        this.logger.error(
          `digest not sent: EMAIL_FROM_ADDRESS is not set to a valid sender address (transport=${transport})`,
        );
      }
      throw err;
    }

    if (transport === 'resend') {
      await this._sendViaResend(from, to, subject, html, headers);
    } else if (transport === 'sendgrid') {
      await this._sendViaSendgrid(from, to, subject, html, headers);
    } else if (transport === 'postmark') {
      await this._sendViaPostmark(from, to, subject, html, headers);
    } else {
      // 'log' transport — dev / test mode.
      this.logger.log(`[email log] user=${userId} template=${templateKey}`);
    }
  }

  private async _sendViaResend(
    from: string,
    to: string,
    subject: string,
    html: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    if (!apiKey) {
      this.logger.warn('RESEND_API_KEY not set — email send skipped');
      return;
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, html, headers }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new ProviderFailure('resend', res.status, providerErrorCode('resend', body));
    }
  }

  private async _sendViaSendgrid(
    from: string,
    to: string,
    subject: string,
    html: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const apiKey = this.config.get<string>('SENDGRID_API_KEY');
    if (!apiKey) {
      this.logger.warn('SENDGRID_API_KEY not set — email send skipped');
      return;
    }
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        // SendGrid takes the address and the name apart.
        from: { email: parseEmailSender(from)?.address, name: EMAIL_SENDER_NAME },
        subject,
        content: [{ type: 'text/html', value: html }],
        headers,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new ProviderFailure('sendgrid', res.status, providerErrorCode('sendgrid', body));
    }
  }

  private async _sendViaPostmark(
    from: string,
    to: string,
    subject: string,
    html: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const apiKey = this.config.get<string>('POSTMARK_SERVER_TOKEN');
    if (!apiKey) {
      this.logger.warn('POSTMARK_SERVER_TOKEN not set — email send skipped');
      return;
    }
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        'X-Postmark-Server-Token': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        From: from,
        To: to,
        Subject: subject,
        HtmlBody: html,
        Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })),
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new ProviderFailure('postmark', res.status, providerErrorCode('postmark', body));
    }
  }

  // ── Private: template helpers ─────────────────────────────────────────────

  private _loadTemplates(): void {
    const dir = path.join(__dirname, 'templates');
    const names = ['digest-client', 'digest-coach', 'digest-client-weekly', 'digest-coach-weekly'];
    for (const name of names) {
      const filePath = path.join(dir, `${name}.hbs`);
      if (fs.existsSync(filePath)) {
        const src = fs.readFileSync(filePath, 'utf-8');
        this.templates.set(name, Handlebars.compile(src));
      } else {
        this.logger.warn(`Template not found: ${filePath}`);
      }
    }
  }

  private _render(templateKey: string, data: Record<string, unknown>): string {
    const tpl = this.templates.get(templateKey);
    if (!tpl) {
      throw new Error(`Unknown template: ${templateKey}`);
    }
    return tpl(data);
  }

  // Throws UnsubscribeKeyMissingError without RECENT_AUTH_SECRET (required at
  // production boot), so the per-user catch records a failed row and no
  // digest goes out without a working unsubscribe link.
  private _links(userId: string): DigestLinks {
    return digestLinksFor(userId);
  }

  private _digestEnabled(envKey: string): boolean {
    const val = this.config.get<string>(envKey);
    return val === undefined || val === '' || val.toLowerCase() !== 'off';
  }

  private _todayIso(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private _thisWeekIso(): string {
    const d = new Date();
    const dayOfWeek = d.getDay(); // 0=Sun, 1=Mon...
    const diff = d.getDate() - dayOfWeek; // last Sunday
    const sunday = new Date(d.setDate(diff));
    return sunday.toISOString().slice(0, 10);
  }

  private _formatDate(d: Date): string {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
}

// HandlebarsTemplateDelegate is the type returned by Handlebars.compile.
type HandlebarsTemplateDelegate = (context: Record<string, unknown>) => string;
