import { ORM_ERROR_NAME, safeDiagnostic } from './orm-diagnostics';
import { redactStripeSecretValues } from './log-redaction';
import { moneyAlertFields } from './money-alert-fields';
import * as Sentry from '@sentry/node';

/**
 * sentry-config — Sentry init options factored out of `src/instrument.ts` so
 * release/environment/tags logic is unit-testable without global side effects.
 * Release precedence: SENTRY_RELEASE → GIT_SHA → RELEASE_VERSION → unset.
 */

/** Service identifier used in the release name and the `service` tag. */
export const SENTRY_SERVICE_NAME = 'growth-project-backend';

/** Resolve the effective environment string. */
export function resolveEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  return env.NODE_ENV || 'production';
}

/** Resolve the release id: SENTRY_RELEASE, else `<service>@<sha>-<env>` from
 * GIT_SHA/RELEASE_VERSION, else undefined. */
export function resolveRelease(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.SENTRY_RELEASE && env.SENTRY_RELEASE.length > 0) {
    return env.SENTRY_RELEASE;
  }
  const sha = env.GIT_SHA || env.RELEASE_VERSION;
  if (sha && sha.length > 0) {
    return `${SENTRY_SERVICE_NAME}@${sha}-${resolveEnvironment(env)}`;
  }
  return undefined;
}

/** Clamp the traces sample rate into [0,1], defaulting to 0.1. */
export function resolveTracesSampleRate(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = parseFloat(env.SENTRY_TRACES_SAMPLE_RATE ?? '0.1');
  if (Number.isNaN(parsed)) {
    return 0.1;
  }
  return Math.min(1, Math.max(0, parsed));
}

/** Strip PII headers from an outbound Sentry event in place. */
export function stripSensitiveHeaders(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const headers = event.request?.headers as Record<string, unknown> | undefined;
  if (headers) {
    delete headers.authorization;
    delete headers.Authorization;
    delete headers.cookie;
    delete headers.Cookie;
  }
  return event;
}

/** The SDK's transaction event type, taken from the hook it is passed to. */
export type SentryTransactionEvent = Parameters<
  NonNullable<Sentry.NodeOptions['beforeSendTransaction']>
>[0];

/** Value shape allowed for the application-owned `code` / `stage` tags (C-636-4). */
const SAFE_CODE_TAG = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * TRACE-FIELDS-BE: what a trace or a span may say. Every list below is closed, so a header, a
 * cookie, a body or any field that a later SDK adds is on none of them and stays on the server.
 */
const SPAN_FIELDS = [
  'sentry.op',
  'sentry.origin',
  'sentry.source',
  'sentry.sample_rate',
  'otel.kind',
  'http.method',
  'http.request.method',
  'http.route',
  'http.status_code',
  'http.response.status_code',
  'server.address',
  'server.port',
  'express.name',
  'express.type',
  'db.system',
  'db.system.name',
  'method', // Prisma's operation, with its model
  'model',
  'gen_ai.system',
  'gen_ai.operation.name',
  'gen_ai.request.model',
  'gen_ai.response.model',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.total_tokens',
];

/** What the SDK samples a trace by; it leaves beside the trace, not in it. */
const SAMPLING_FACTS = [
  'trace_id',
  'public_key',
  'org_id',
  'environment',
  'release',
  'transaction',
  'sampled',
  'sample_rate',
  'sample_rand',
] as const;

/** Attributes that hold an address. */
const ADDRESS_FIELDS = ['http.url', 'http.target', 'url', 'url.full', 'url.path'];

/** A copy that holds the named keys and nothing else. */
function pick<T extends object, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> {
  const out = { ...from };
  const named: readonly PropertyKey[] = keys;
  for (const key of Reflect.ownKeys(out)) {
    if (!named.includes(key)) Reflect.deleteProperty(out, key);
  }
  return out;
}

/** The application-owned tags that an error report or a trace may carry. */
function safeTags<V>(tags: Record<string, V> = {}): Record<string, V> {
  return pick(tags, [
    'request_id',
    'http.method',
    'http.path',
    'service',
    'runtime',
    'environment',
    'release',
  ]);
}

function withoutQuery(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/** A part of an outgoing path that says what was called: `v1`, `payment_intents`. */
const PLAIN_PART = /^(?:v\d{1,2}|[a-z][a-z._-]{0,23})$/;

/**
 * B-918-2: an outgoing address, or a name that holds one, as its host and the plain parts of its
 * path. Any other part is told as `:id`, as a route tells it.
 */
function atPlainPath(value: string): string {
  return withoutQuery(value).replace(/:\/\/[^/]*|(?<=\/)[^/]+/g, (part) =>
    part.startsWith('://') || PLAIN_PART.test(part) ? part : ':id',
  );
}

/** An incoming address as its host and route: the path itself can hold an invitation or an id. */
function atRoute(address: string, route: string): string {
  return (/^[a-z]+:\/\/[^/?#]*/i.exec(address)?.[0] ?? '') + route;
}

/** The allowed attributes of a trace or span. `route` is given for an incoming request only. */
function scrubSpanData<V>(data: Record<string, V>, route?: string): Record<string, V | string> {
  const out: Record<string, V | string> = pick(data, SPAN_FIELDS);
  for (const [key, value] of Object.entries(pick(data, ADDRESS_FIELDS))) {
    const address = String(value);
    out[key] = route === undefined ? atPlainPath(address) : atRoute(address, route);
  }
  return out;
}

/**
 * C-636-5: trace transactions are not error events, so beforeSend never sees them. A trace keeps
 * its name, method, route, status, times and release, and for each span what it called and for how
 * long; an address goes without its query and its ids. Returns a new event from closed lists.
 */
export function scrubTransactionEvent(event: SentryTransactionEvent): SentryTransactionEvent {
  const { transaction: name = '', request, contexts = {}, sdkProcessingMetadata = {} } = event;
  const { trace, response } = contexts;
  const route = String(trace?.data?.['http.route'] ?? '/[unmatched]');
  const incoming = trace?.op === 'http.server';
  const title = incoming ? `${name.split(' ')[0]} ${route}` : atPlainPath(name);
  const facts = sdkProcessingMetadata.dynamicSamplingContext;
  return {
    ...pick(event, ['type', 'event_id', 'platform', 'environment', 'release', 'sdk']),
    ...pick(event, ['timestamp', 'start_timestamp', 'transaction_info']),
    transaction: title,
    tags: safeTags(event.tags),
    request: request && {
      method: request.method,
      url: request.url && atRoute(request.url, route),
    },
    contexts: {
      ...pick(contexts, ['app', 'device', 'os', 'runtime']),
      response: response && pick(response, ['status_code']),
      trace: trace && {
        span_id: trace.span_id,
        trace_id: trace.trace_id,
        ...pick(trace, ['parent_span_id', 'op', 'origin', 'status']),
        data: scrubSpanData(trace.data ?? {}, incoming ? route : undefined),
      },
    },
    spans: event.spans?.map((span) => ({
      ...pick(span, ['span_id', 'trace_id', 'parent_span_id', 'op', 'origin', 'status']),
      ...pick(span, ['timestamp', 'start_timestamp']),
      data: scrubSpanData(span.data),
      description:
        span.description && span.op?.startsWith('http')
          ? atPlainPath(span.description)
          : span.description,
    })),
    sdkProcessingMetadata: {
      ...pick(sdkProcessingMetadata, ['spanCountBeforeProcessing']),
      dynamicSamplingContext: facts && {
        ...pick(facts, SAMPLING_FACTS),
        // A trace that a caller began is known by the caller's name for it.
        ...(!trace?.parent_span_id && { transaction: title }),
      },
    },
  };
}

/**
 * KEYS-READY: exception and message text still pass, minus any Stripe or Supabase key value, any
 * bearer value or signed token, and any header value that the runtime refused and quoted.
 */
function scrubText(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined; // an Error can hold an object as its message
  return redactStripeSecretValues(text)
    .replace(/^([^"]*)"[^]*"(?= is an invalid header value)/, '$1"[REDACTED]"')
    .replace(/\b(?:Bearer\s+|eyJ)[\w.~+/=-]{20,}/gi, '[REDACTED]');
}

/** Build the Sentry init options from the environment. Pure (no side effects). */
export function buildSentryOptions(
  dsn: string,
  env: NodeJS.ProcessEnv = process.env,
): Sentry.NodeOptions {
  const environment = resolveEnvironment(env);
  const release = resolveRelease(env);
  return {
    dsn,
    environment,
    release,
    tracesSampleRate: resolveTracesSampleRate(env),
    initialScope: {
      tags: {
        service: SENTRY_SERVICE_NAME,
        runtime: 'node',
        environment,
        ...(release ? { release } : {}),
      },
    },
    beforeSendTransaction(event) {
      return scrubTransactionEvent(event);
    },
    // Neither a trace nor an error report carries breadcrumbs, so none are collected.
    maxBreadcrumbs: 0,
    beforeSend(event, hint) {
      const original = hint.originalException;
      if (
        safeDiagnostic(original) !== original ||
        event.exception?.values?.some((item) => ORM_ERROR_NAME.test(item.type ?? ''))
      ) {
        // Allowlist the diagnostic envelope; never forward request bodies,
        // breadcrumbs, frame locals, contexts or extras from an ORM failure.
        return {
          type: undefined,
          event_id: event.event_id,
          timestamp: event.timestamp,
          environment: event.environment,
          release: event.release,
          level: event.level,
          tags: { request_id: event.tags?.request_id },
          exception: {
            values: [{ type: 'DatabaseRequestError', value: 'Database request failed' }],
          },
        };
      }
      // Default SDK integrations add concrete URLs, queries and headers after
      // the HTTP filter has selected a safe route template. Do not forward
      // that automatic metadata (including duplicate copies in transaction
      // names, breadcrumbs or contexts). Keep application-owned correlation
      // and ordinary exception diagnostics. This is an error-event metadata
      // boundary, not a sanitizer for arbitrary exception text or trace spans.
      const tags: NonNullable<Sentry.ErrorEvent['tags']> = safeTags(event.tags);
      // C-636-4: application-owned machine codes (e.g. DATA_EXPORT_*,
      // STORAGE_TIMEOUT) and stage names, only when they look like a code.
      for (const key of ['code', 'stage']) {
        const value = event.tags?.[key];
        if (typeof value === 'string' && SAFE_CODE_TAG.test(value)) tags[key] = value;
      }
      return {
        type: undefined,
        event_id: event.event_id,
        timestamp: event.timestamp,
        environment: event.environment,
        release: event.release,
        level: event.level,
        platform: event.platform,
        exception: event.exception && {
          ...event.exception,
          values: event.exception.values?.map((item) => ({
            ...item,
            value: scrubText(item.value),
          })),
        },
        message: scrubText(event.message),
        logentry: event.logentry && { message: scrubText(event.logentry.message) },
        tags,
        // MONEY-ALERTS-BE: the listed row ids and words of an alert, and its fingerprint.
        ...moneyAlertFields(event),
      };
    },
  };
}

/**
 * Initialise Sentry. No-op (returns false) when `SENTRY_DSN` is unset so dev/test
 * need no DSN; returns true when actually initialised.
 */
export function initSentry(env: NodeJS.ProcessEnv = process.env): boolean {
  const dsn = env.SENTRY_DSN;
  if (!dsn || dsn.length === 0) {
    return false;
  }
  Sentry.init(buildSentryOptions(dsn, env));
  return true;
}
