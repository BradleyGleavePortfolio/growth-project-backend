import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { AiEgressService, PerplexityHandle } from '../ai-egress/ai-egress.service';
import { noClientDataSubject } from '../ai-egress/ai-egress.types';
import { createPerplexityClient } from '../ai-egress/provider-clients';
import { romanRequiresCoach } from '../roman/roman-requires-coach';
import { ROMAN_MANNER } from '../roman/voice/roman-manner';
import { firstNameOf } from '../engagement/welcome-template';

export type WinType =
  | 'logged_first_weight'
  | 'set_first_goal'
  | 'first_checkin'
  | 'first_meal';

const VALID_WIN_TYPES = new Set<WinType>([
  'logged_first_weight',
  'set_first_goal',
  'first_checkin',
  'first_meal',
]);

export function isValidWinType(value: unknown): value is WinType {
  return typeof value === 'string' && VALID_WIN_TYPES.has(value as WinType);
}

/** The Day One note of a client with a coach. Nothing about the client is sent. */
export const FIRST_WIN_SYSTEM_PROMPT =
  `${ROMAN_MANNER} ` +
  'You write to a client of a fitness and lifestyle program. ' +
  'Write exactly 2 sentences. No emoji. No exclamation marks. No hype words. ' +
  'Numbers over adjectives. Address the client directly using "you" and "your". ' +
  'Explain what this first step means for their progress, ' +
  'and why consistency with this action over the next 90 days matters. ' +
  'Do not say or imply the action is already done, and do not mention a coach.';

// Deterministic fallback messages per win-type — used when PERPLEXITY_API_KEY
// is unset or the upstream call fails. These follow the voice doctrine: no
// emoji, no hype, numbers over adjectives.
const FALLBACK_MESSAGES: Record<WinType, string> = {
  logged_first_weight:
    'Your first weight log sets the baseline every future measurement is compared against. Tracking consistently, even on days the number is not where you want it, is the discipline that produces results over 90 days.',
  set_first_goal:
    'Setting a clear goal turns a direction into a destination. Every decision from here — what you eat, when you train — can now be tested against that target.',
  first_checkin:
    'Checking off your daily habits is the smallest unit of progress. One tick a day, repeated for 90 days, is the consistency that compounds into results.',
  first_meal:
    'Logging your first meal starts your nutrition baseline. Three days of honest data says more about your habits than any intake form.',
};

// GAPS3-F2 (owner: "clients with no coach get a NON-AI Day One win that pops
// up in Roman's character"), wording approved verbatim (owner item 16,
// 2026-10-14; DECISIONS #C3-DAYONE): C3-S-85 meal, C3-S-86 weight, C3-S-87
// habits. Fixed text; no AI call.
const COACHLESS_NOTES: Partial<Record<WinType, (name: string) => string>> = {
  first_meal: (name) =>
    `Your first meal is logged, ${name}. A few days of meals like this tell your plan more than any form.`,
  logged_first_weight: (name) =>
    `Your starting weight is in, ${name}. Every weigh-in from here is measured against today.`,
  first_checkin: (name) =>
    `Today's habits are ticked, ${name}. One tick a day is how a streak starts.`,
};

/** The fixed note; with no approved note or no first name, the deterministic message above. */
function coachlessNote(winType: WinType, name: string | null): string {
  const note = COACHLESS_NOTES[winType];
  const first = firstNameOf(name);
  return note && first ? note(first) : FALLBACK_MESSAGES[winType];
}

@Injectable()
export class FirstWinService {
  private readonly logger = new Logger(FirstWinService.name);

  // Lazy-init: OpenAI SDK v5+ throws synchronously when apiKey is empty,
  // so we defer construction until first use and read the env var at call
  // time. Returns null when the key is unset so callers can fall back to
  // the deterministic message without an exception path.
  private _perplexity: PerplexityHandle | null = null;
  private _perplexityInitialized = false;
  private getPerplexityClient(): PerplexityHandle | null {
    if (!this._perplexityInitialized) {
      const key = process.env.PERPLEXITY_API_KEY?.trim();
      this._perplexity = key ? createPerplexityClient(key) : null;
      this._perplexityInitialized = true;
    }
    return this._perplexity;
  }

  constructor(
    private readonly prisma: PrismaService,
    // R2b — every provider request goes through the egress gate. This one is
    // the fixed_template exemption: the prompt is one of four fixed strings
    // chosen by the WinType enum; no user id, name or value is sent.
    private readonly egress: AiEgressService,
  ) {}

  /**
   * Marks the Day 1 Win as completed for the given user and generates a
   * 2-sentence AI message explaining what that first data point means.
   *
   * Idempotent: if `first_win_completed_at` is already set the existing
   * timestamp is returned unchanged — no second write is made. The AI
   * message is still generated on re-calls so the mobile can re-display it.
   *
   * @param userId  The internal User.id (UUID)
   * @param winType The specific win action the client completed
   * @returns { completedAt, aiMessage }
   */
  async complete(
    userId: string,
    winType: WinType,
  ): Promise<{ completedAt: Date; aiMessage: string }> {
    // Read current state first to avoid a write on every call (idempotency).
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { first_win_completed_at: true, role: true, coach_id: true, name: true },
    });

    let completedAt: Date;

    if (user.first_win_completed_at !== null) {
      // Already completed — return the original timestamp. No DB write.
      completedAt = user.first_win_completed_at;
    } else {
      completedAt = new Date();
      await this.prisma.user.update({
        where: { id: userId },
        data: { first_win_completed_at: completedAt },
      });
    }

    // Generate the AI message fire-and-forget-style as an async operation that
    // we still await here — the delay is acceptable (< 3s in practice) because
    // this is a one-time first-open event. See README for the async-polling
    // alternative if latency becomes a concern.
    // A client with no coach (the same check as Roman's 403
    // ROMAN_REQUIRES_COACH, on the row read above in this request) gets the
    // fixed note: no provider, egress, consent read or credit use.
    const aiMessage = romanRequiresCoach(user)
      ? coachlessNote(winType, user.name)
      : await this.generateFirstDataPointMessage(winType);

    return { completedAt, aiMessage };
  }

  /**
   * Returns whether the Day 1 Win has been completed and when.
   *
   * @param userId The internal User.id (UUID)
   */
  async getStatus(
    userId: string,
  ): Promise<{ completed: boolean; completedAt: string | null }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { first_win_completed_at: true },
    });

    const completedAt = user.first_win_completed_at;
    return {
      completed: completedAt !== null,
      completedAt: completedAt ? completedAt.toISOString() : null,
    };
  }

  /**
   * Generates a 2-sentence coaching message explaining what the client's
   * first data point means. Falls back to a deterministic message if
   * Perplexity is unavailable or slow.
   *
   * Voice doctrine enforced in system prompt: no emoji, no hype, numbers
   * over adjectives, 2 sentences only.
   */
  private async generateFirstDataPointMessage(winType: WinType): Promise<string> {
    const perplexity = this.getPerplexityClient();
    if (!perplexity) {
      return FALLBACK_MESSAGES[winType];
    }

    // FU-FIRSTRUN-126 (AUDIT-01-125 U-01-3): the win is recorded the moment
    // the client taps a card on the Day One screen, BEFORE anything is
    // logged; the app then opens the logger. The label says what the client
    // chose to do, so the message never claims an action that has not
    // happened yet. `first_checkin` opens the habit list (there is no client
    // check-in screen) and is shown to clients without a coach too.
    const winLabel: Record<WinType, string> = {
      logged_first_weight: 'chosen to log their starting body weight as their first step',
      set_first_goal:      'chosen to set their first 90-day goal as their first step',
      first_checkin:       'chosen to check off their daily habits as their first step',
      first_meal:          'chosen to log their first meal as their first step',
    };

    const userMessage = `The client has just ${winLabel[winType]}. Write the 2-sentence message.`;

    try {
      const response = await this.egress.perplexityChatCreate(
        perplexity,
        noClientDataSubject('fixed_template'),
        'first_win',
        {
        model: 'sonar-pro',
        messages: [
          { role: 'system', content: FIRST_WIN_SYSTEM_PROMPT },
          { role: 'user',   content: userMessage },
        ],
        temperature: 0.4,
        max_tokens: 120,
        },
      );

      const text = response.choices[0]?.message?.content?.trim() ?? '';
      if (text.length > 10) return text;

      this.logger.warn('first-win: Perplexity returned empty content, using fallback');
      return FALLBACK_MESSAGES[winType];
    } catch (err) {
      // Fire-and-forget principle: AI failure must never break the primary
      // win-completion operation. Log and return the deterministic fallback.
      this.logger.error('first-win: Perplexity call failed, using fallback', err);
      return FALLBACK_MESSAGES[winType];
    }
  }
}
