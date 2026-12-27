/**
 * ROMAN-HEALTH-BE (owner list item 48, #ALM-E122): is Roman's model answering?
 *
 * Re-adds the boot probe that closed b#598 carried, written fresh on today's
 * Roman code. One fixed "ping" goes to Roman's turn model with the turn's own
 * thinking and effort settings (so the probe proves the request shape every
 * real turn sends), through the AI egress gate under the `health_probe`
 * exemption: the text is fixed and carries no client data.
 *
 * - Only while FEATURE_ROMAN_CHAT_ENABLED is on: RomanService never drives the
 *   model while the switch is off, and neither does this probe.
 * - At boot, then every ROMAN_HEALTH_REPROBE_MS (a few tokens per probe).
 *   Skipped at boot under NODE_ENV=test, like the coach-AI probe, so unit
 *   suites stay off the network.
 * - One probe at a time; a hung request is aborted at the deadline.
 * - Logs and Sentry carry the error class and HTTP status only, never the
 *   provider's message. A fall to down is reported once, not every probe.
 *
 * GET /health/roman (RomanHealthController) only reads the last result.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { AiEgressService, AnthropicHandle } from '../../ai-egress/ai-egress.service';
import { noClientDataSubject } from '../../ai-egress/ai-egress.types';
import {
  ROMAN_ANTHROPIC_CLIENT,
  ROMAN_MODEL_PHASE_1,
  ROMAN_TURN_EFFORT,
  ROMAN_TURN_THINKING,
} from '../anthropic-client.provider';
import { isRomanChatEnabled } from '../roman.feature';
import { romanErrorTag } from '../roman-error-tag';

/** How often a running machine checks the model again. */
export const ROMAN_HEALTH_REPROBE_MS = 15 * 60 * 1000;
/** Whole-probe deadline, gate retries included. */
export const ROMAN_HEALTH_PROBE_TIMEOUT_MS = 15_000;
/** The probe's only text: fixed, no client data (`health_probe` exemption). */
export const ROMAN_HEALTH_PROBE_TEXT = 'ping';
/** Output cap for the probe, as the coach-AI probe (a few tokens per probe). */
export const ROMAN_HEALTH_PROBE_MAX_TOKENS = 4;

/**
 * off: the Roman switch is off (no probe is made).
 * unconfigured: the switch is on but there is no model key.
 * starting: the switch is on and no probe has finished yet.
 * ready / down: the last probe answered / failed.
 */
export type RomanHealthStatus = 'off' | 'unconfigured' | 'starting' | 'ready' | 'down';

export interface RomanHealthSnapshot {
  status: RomanHealthStatus;
  enabled: boolean;
  model: string;
  probedAt: Date | null;
}

class RomanHealthProbeDeadline extends Error {
  constructor() {
    super('roman_health_probe_deadline');
    this.name = 'TimeoutError';
  }
}

@Injectable()
export class RomanModelHealthService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RomanModelHealthService.name);
  private last: { ok: boolean; at: Date } | null = null;
  private inFlight: Promise<RomanHealthSnapshot> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly egress: AiEgressService,
    @Optional()
    @Inject(ROMAN_ANTHROPIC_CLIENT)
    private readonly client: AnthropicHandle | null = null,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.liveProbesAllowed()) return;
    void this.probe();
    this.timer = setInterval(() => void this.probe(), ROMAN_HEALTH_REPROBE_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** False under NODE_ENV=test: unit suites never probe at boot. */
  liveProbesAllowed(): boolean {
    return process.env.NODE_ENV !== 'test';
  }

  /** What GET /health/roman reports. Reads the switch now; never calls the model. */
  snapshot(): RomanHealthSnapshot {
    const enabled = isRomanChatEnabled();
    const base = { enabled, model: ROMAN_MODEL_PHASE_1 };
    if (!enabled) return { ...base, status: 'off', probedAt: null };
    if (!this.client) return { ...base, status: 'unconfigured', probedAt: null };
    if (!this.last) return { ...base, status: 'starting', probedAt: null };
    return { ...base, status: this.last.ok ? 'ready' : 'down', probedAt: this.last.at };
  }

  /** Probe now; a call while a probe is in flight shares it. Never throws. */
  probe(): Promise<RomanHealthSnapshot> {
    if (!this.inFlight) {
      this.inFlight = this.probeOnce().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async probeOnce(): Promise<RomanHealthSnapshot> {
    if (!isRomanChatEnabled() || !this.client) return this.snapshot();
    const abort = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.egress.anthropicMessagesCreate(
          this.client,
          noClientDataSubject('health_probe'),
          'roman.health_probe',
          {
            model: ROMAN_MODEL_PHASE_1,
            max_tokens: ROMAN_HEALTH_PROBE_MAX_TOKENS,
            // The turn's own settings, so the probe proves what every turn sends.
            thinking: ROMAN_TURN_THINKING,
            output_config: { effort: ROMAN_TURN_EFFORT },
            messages: [{ role: 'user', content: ROMAN_HEALTH_PROBE_TEXT }],
          },
          { timeout: ROMAN_HEALTH_PROBE_TIMEOUT_MS, signal: abort.signal },
        ),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            abort.abort();
            reject(new RomanHealthProbeDeadline());
          }, ROMAN_HEALTH_PROBE_TIMEOUT_MS);
          deadline.unref?.();
        }),
      ]);
      this.record(true, null);
    } catch (err) {
      this.record(false, err);
    } finally {
      clearTimeout(deadline);
    }
    return this.snapshot();
  }

  private record(ok: boolean, err: unknown): void {
    const wasDown = this.last !== null && !this.last.ok;
    const wasReady = this.last?.ok === true;
    this.last = { ok, at: new Date() };
    if (ok) {
      if (!wasReady) this.logger.log(`roman.health ready model=${ROMAN_MODEL_PHASE_1}`);
      return;
    }
    if (wasDown) return;
    // Content-free: the error class and HTTP status, never the provider's text.
    const tag = romanErrorTag(err);
    this.logger.error(`roman.health down model=${ROMAN_MODEL_PHASE_1} error=${tag}`);
    const alert = new Error(`roman.health down model=${ROMAN_MODEL_PHASE_1} error=${tag}`);
    alert.name = 'RomanModelDown';
    Sentry.captureException(alert, { tags: { job: 'roman-health' } });
  }
}
