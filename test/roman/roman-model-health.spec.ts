/**
 * ROMAN-HEALTH-BE (owner list item 48, #ALM-E122): Roman's boot probe and
 * GET /health/roman, re-added on today's Roman code (closed b#598 was the guide).
 *
 * The probe is one fixed "ping" to Roman's turn model with the turn's own
 * thinking and effort settings, sent through the AI egress gate under the
 * `health_probe` exemption. The route only reads the last probe: a public GET
 * never reaches the model. Every case below uses the REAL AiEgressService over
 * a fake Anthropic client, so nothing leaves the machine.
 */
jest.mock('@sentry/node', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { INestApplication, Logger, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as Sentry from '@sentry/node';
import { CacheControlInterceptor } from '../../src/common/cache-control.interceptor';
import { IS_PUBLIC_KEY } from '../../src/common/decorators/public.decorator';
import {
  AiEgressService,
  AnthropicHandle,
  type AnthropicMessagesClient,
} from '../../src/ai-egress/ai-egress.service';
import {
  ROMAN_ANTHROPIC_CLIENT,
  ROMAN_MODEL_PHASE_1,
  ROMAN_TURN_EFFORT,
  ROMAN_TURN_THINKING,
} from '../../src/roman/anthropic-client.provider';
import { FEATURE_ROMAN_CHAT_ENABLED_ENV } from '../../src/roman/roman.feature';
import { RomanModule } from '../../src/roman/roman.module';
import { egressWithGrants } from '../ai-egress/ai-egress.fakes';

// Tests first: the two modules under test arrive in the next commit. Until
// then they are loaded by path with their contract written out here, so this
// file type-checks on main and fails at run time (red at main).
type RomanHealthStatus = 'off' | 'unconfigured' | 'starting' | 'ready' | 'down';
interface RomanHealthSnapshot {
  status: RomanHealthStatus;
  enabled: boolean;
  model: string;
  probedAt: Date | null;
}
interface RomanModelHealthServiceContract {
  probe(): Promise<RomanHealthSnapshot>;
  snapshot(): RomanHealthSnapshot;
  liveProbesAllowed(): boolean;
  onApplicationBootstrap(): void;
  onModuleDestroy(): void;
}
const {
  ROMAN_HEALTH_PROBE_MAX_TOKENS,
  ROMAN_HEALTH_PROBE_TEXT,
  ROMAN_HEALTH_PROBE_TIMEOUT_MS,
  ROMAN_HEALTH_REPROBE_MS,
  RomanModelHealthService,
} = jest.requireActual<{
  ROMAN_HEALTH_PROBE_MAX_TOKENS: number;
  ROMAN_HEALTH_PROBE_TEXT: string;
  ROMAN_HEALTH_PROBE_TIMEOUT_MS: number;
  ROMAN_HEALTH_REPROBE_MS: number;
  RomanModelHealthService: Type<RomanModelHealthServiceContract> &
    (new (
      egress: AiEgressService,
      client: AnthropicHandle | null,
    ) => RomanModelHealthServiceContract);
}>('../../src/roman/health/roman-model-health.service');
const { RomanHealthController } = jest.requireActual<{ RomanHealthController: Type<unknown> }>(
  '../../src/roman/health/roman-health.controller',
);

const SENTINEL = 'SYNTHETIC_UPSTREAM_DETAIL_0000';
const OK_MESSAGE = {
  id: 'msg_probe',
  type: 'message',
  role: 'assistant',
  model: ROMAN_MODEL_PHASE_1,
  content: [{ type: 'text', text: 'pong' }],
  stop_reason: 'max_tokens',
  usage: { input_tokens: 8, output_tokens: 4 },
};

function upstreamNotFound(): Error {
  const err = new Error(`model not found: ${SENTINEL}`);
  err.name = 'NotFoundError';
  Object.assign(err, { status: 404 });
  return err;
}

function fakeClient() {
  const create = jest.fn();
  create.mockResolvedValue(OK_MESSAGE);
  const stream = jest.fn();
  const raw: AnthropicMessagesClient = { messages: { create, stream } };
  return { handle: AnthropicHandle.bind(raw), create };
}

function setFlag(on: boolean): void {
  if (on) process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV] = 'true';
  else delete process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV];
}

const savedFlag = process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV];
const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
const logWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
const logLog = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

function loggedText(): string {
  return [...logError.mock.calls, ...logWarn.mock.calls, ...logLog.mock.calls]
    .map((call) => JSON.stringify(call))
    .join('\n');
}

afterEach(() => {
  jest.useRealTimers();
  jest.mocked(Sentry.captureException).mockClear();
  jest.mocked(Sentry.captureMessage).mockClear();
  logError.mockClear();
  logWarn.mockClear();
  logLog.mockClear();
});

afterAll(() => {
  if (savedFlag === undefined) delete process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV];
  else process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV] = savedFlag;
  logError.mockRestore();
  logWarn.mockRestore();
  logLog.mockRestore();
});

describe('Roman model health probe', () => {
  it('sends one fixed ping with the turn model, thinking and effort, through the gate as a health probe', async () => {
    setFlag(true);
    const { handle, create } = fakeClient();
    const { egress } = egressWithGrants();
    const gate = jest.spyOn(egress, 'anthropicMessagesCreate');
    const svc = new RomanModelHealthService(egress, handle);

    const snap = await svc.probe();

    expect(create).toHaveBeenCalledTimes(1);
    const [body, options] = create.mock.calls[0];
    expect(body).toEqual({
      model: ROMAN_MODEL_PHASE_1,
      max_tokens: ROMAN_HEALTH_PROBE_MAX_TOKENS,
      thinking: ROMAN_TURN_THINKING,
      output_config: { effort: ROMAN_TURN_EFFORT },
      messages: [{ role: 'user', content: ROMAN_HEALTH_PROBE_TEXT }],
    });
    expect(ROMAN_HEALTH_PROBE_TEXT).toBe('ping');
    expect(ROMAN_HEALTH_PROBE_MAX_TOKENS).toBeLessThanOrEqual(8);
    expect(options).toEqual(
      expect.objectContaining({ timeout: ROMAN_HEALTH_PROBE_TIMEOUT_MS, maxRetries: 0 }),
    );
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // The no-client-data exemption and a surface of its own, so logs tell it from a chat turn.
    expect(gate.mock.calls[0][1]).toEqual({ kind: 'no_client_data', reason: 'health_probe' });
    expect(gate.mock.calls[0][2]).toBe('roman.health_probe');
    expect(snap.status).toBe('ready');
    expect(snap.enabled).toBe(true);
    expect(snap.model).toBe(ROMAN_MODEL_PHASE_1);
    expect(snap.probedAt).toBeInstanceOf(Date);
  });

  it('makes no model call while the Roman switch is off', async () => {
    setFlag(false);
    const { handle, create } = fakeClient();
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    const snap = await svc.probe();

    expect(create).not.toHaveBeenCalled();
    expect(snap).toEqual(
      expect.objectContaining({ status: 'off', enabled: false, probedAt: null }),
    );
  });

  it('reports unconfigured, with no model call, when there is no model key', async () => {
    setFlag(true);
    const { egress } = egressWithGrants();
    const gate = jest.spyOn(egress, 'anthropicMessagesCreate');
    const svc = new RomanModelHealthService(egress, null);

    const snap = await svc.probe();

    expect(gate).not.toHaveBeenCalled();
    expect(snap.status).toBe('unconfigured');
  });

  it('a failed probe is down; logs and Sentry carry the error class and status only', async () => {
    setFlag(true);
    const { handle, create } = fakeClient();
    create.mockRejectedValue(upstreamNotFound());
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    const snap = await svc.probe();

    expect(snap.status).toBe('down');
    expect(snap.probedAt).toBeInstanceOf(Date);
    expect(logError).toHaveBeenCalled();
    expect(loggedText()).toContain('NotFoundError');
    expect(loggedText()).toContain('status=404');
    expect(loggedText()).not.toContain(SENTINEL);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const reported = jest.mocked(Sentry.captureException).mock.calls[0][0] as Error;
    expect(reported.message).not.toContain(SENTINEL);
    expect(JSON.stringify(jest.mocked(Sentry.captureException).mock.calls)).not.toContain(SENTINEL);
  });

  it('reports a fall to down once, not on every failed probe, and logs the recovery', async () => {
    setFlag(true);
    const { handle, create } = fakeClient();
    create.mockRejectedValue(upstreamNotFound());
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    await svc.probe();
    await svc.probe();
    await svc.probe();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);

    create.mockResolvedValue(OK_MESSAGE);
    const snap = await svc.probe();
    expect(snap.status).toBe('ready');
    expect(logLog.mock.calls.map((c) => String(c[0])).join('\n')).toContain('roman.health ready');

    create.mockRejectedValue(upstreamNotFound());
    await svc.probe();
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('runs one probe at a time: a second call while one is in flight shares it', async () => {
    setFlag(true);
    const { handle, create } = fakeClient();
    let answer: (value: unknown) => void = () => undefined;
    create.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    const first = svc.probe();
    const second = svc.probe();
    await new Promise((resolve) => setImmediate(resolve));
    answer(OK_MESSAGE);
    const [a, b] = await Promise.all([first, second]);

    expect(create).toHaveBeenCalledTimes(1);
    expect(a.status).toBe('ready');
    expect(b.status).toBe('ready');
  });

  it('a probe that never answers is ended at the deadline and reads as down', async () => {
    jest.useFakeTimers();
    setFlag(true);
    const { handle, create } = fakeClient();
    let seen: AbortSignal | undefined;
    create.mockImplementation((_body: unknown, options: { signal?: AbortSignal }) => {
      seen = options.signal;
      return new Promise(() => undefined);
    });
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    const pending = svc.probe();
    await jest.advanceTimersByTimeAsync(ROMAN_HEALTH_PROBE_TIMEOUT_MS + 1);
    const snap = await pending;

    expect(snap.status).toBe('down');
    expect(seen?.aborted).toBe(true);
    // The next probe is not blocked by the hung one.
    create.mockResolvedValue(OK_MESSAGE);
    expect((await svc.probe()).status).toBe('ready');
  });

  it('boot probes once, re-probes every 15 minutes, and stops on shutdown', async () => {
    jest.useFakeTimers();
    setFlag(true);
    const { handle, create } = fakeClient();
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);
    // The default skips live probes at boot under NODE_ENV=test (next case).
    jest.spyOn(svc, 'liveProbesAllowed').mockReturnValue(true);

    expect(ROMAN_HEALTH_REPROBE_MS).toBe(15 * 60 * 1000);
    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(svc.snapshot().status).toBe('ready');

    await jest.advanceTimersByTimeAsync(ROMAN_HEALTH_REPROBE_MS);
    expect(create).toHaveBeenCalledTimes(2);

    svc.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(ROMAN_HEALTH_REPROBE_MS * 3);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('makes no live probe at boot under NODE_ENV=test', async () => {
    jest.useFakeTimers();
    setFlag(true);
    const { handle, create } = fakeClient();
    const svc = new RomanModelHealthService(egressWithGrants().egress, handle);

    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(ROMAN_HEALTH_REPROBE_MS * 2);

    expect(create).not.toHaveBeenCalled();
    expect(svc.snapshot().status).toBe('starting');
    svc.onModuleDestroy();
  });

  it('RomanModule provides the service and mounts the route', () => {
    const providers: unknown[] = Reflect.getMetadata('providers', RomanModule);
    const controllers: unknown[] = Reflect.getMetadata('controllers', RomanModule);
    expect(providers).toContain(RomanModelHealthService);
    expect(controllers).toContain(RomanHealthController);
  });
});

describe('GET /health/roman', () => {
  let app: INestApplication;
  let baseUrl: string;
  let svc: RomanModelHealthServiceContract;
  let fake: ReturnType<typeof fakeClient>;

  async function boot(handle: AnthropicHandle | null): Promise<void> {
    const { egress } = egressWithGrants();
    const module = await Test.createTestingModule({
      controllers: [RomanHealthController],
      providers: [
        RomanModelHealthService,
        { provide: AiEgressService, useValue: egress },
        { provide: ROMAN_ANTHROPIC_CLIENT, useValue: handle },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalInterceptors(new CacheControlInterceptor());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    svc = app.get(RomanModelHealthService);
  }

  async function get(): Promise<{
    status: number;
    cache: string | null;
    body: Record<string, unknown>;
  }> {
    const res = await fetch(new URL('/health/roman', baseUrl));
    return {
      status: res.status,
      cache: res.headers.get('cache-control'),
      body: (await res.json()) as Record<string, unknown>,
    };
  }

  afterEach(async () => {
    await app?.close();
  });

  it('is public (no sign-in) and not behind the Roman switch', async () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, RomanHealthController)).toBe(true);
    setFlag(false);
    fake = fakeClient();
    await boot(fake.handle);

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.cache).toBe('no-store');
    expect(res.body).toEqual({
      ok: true,
      status: 'off',
      enabled: false,
      model: ROMAN_MODEL_PHASE_1,
      probed_at: null,
      timestamp: expect.any(String),
    });
    expect(fake.create).not.toHaveBeenCalled();
  });

  it('answers 200 ready after a good probe, and a GET never reaches the model', async () => {
    setFlag(true);
    fake = fakeClient();
    await boot(fake.handle);
    await svc.probe();
    expect(fake.create).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 5; i++) {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          ok: true,
          status: 'ready',
          enabled: true,
          probed_at: expect.any(String),
        }),
      );
    }
    expect(fake.create).toHaveBeenCalledTimes(1);
  });

  it('answers 200 starting before the first probe has finished', async () => {
    setFlag(true);
    fake = fakeClient();
    await boot(fake.handle);

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({ ok: true, status: 'starting', probed_at: null }),
    );
    expect(fake.create).not.toHaveBeenCalled();
  });

  it('answers 503 down while Roman is on and the last probe failed, with no error text', async () => {
    setFlag(true);
    fake = fakeClient();
    fake.create.mockRejectedValue(upstreamNotFound());
    await boot(fake.handle);
    await svc.probe();

    const res = await get();

    expect(res.status).toBe(503);
    expect(res.cache).toBe('no-store');
    expect(res.body).toEqual(expect.objectContaining({ ok: false, status: 'down', enabled: true }));
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });

  it('answers 503 unconfigured while Roman is on with no model key', async () => {
    setFlag(true);
    await boot(null);
    await svc.probe();

    const res = await get();

    expect(res.status).toBe(503);
    expect(res.body).toEqual(
      expect.objectContaining({ ok: false, status: 'unconfigured', enabled: true }),
    );
  });

  it('answers 200 off once Roman is switched off, whatever the last probe said', async () => {
    setFlag(true);
    fake = fakeClient();
    fake.create.mockRejectedValue(upstreamNotFound());
    await boot(fake.handle);
    await svc.probe();
    setFlag(false);

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ ok: true, status: 'off', enabled: false }));
  });
});
