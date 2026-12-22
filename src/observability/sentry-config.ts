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

/** Span / trace attributes that carry a full URL or a query string (C-636-5). */
const URL_ATTRIBUTES = ['http.url', 'http.target', 'url.full', 'url', 'http.route.full'];
const QUERY_ATTRIBUTES = ['url.query', 'http.query', 'http.query_string'];

function withoutQuery(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/** B-918-2: Crisp people URLs carry the person's email in the path. */
function redactCrispPath(value: string): string {
  return value.replace(/(api\.crisp\.chat)[^\s?#]*/gi, '$1/[redacted]');
}

function scrubSpanData<D extends object>(data: D | undefined): D | undefined {
  if (!data) return data;
  const out = { ...data };
  for (const key of URL_ATTRIBUTES) {
    const value: unknown = Reflect.get(out, key);
    if (typeof value === 'string') Reflect.set(out, key, redactCrispPath(withoutQuery(value)));
  }
  for (const key of QUERY_ATTRIBUTES) Reflect.deleteProperty(out, key);
  if (Object.values(out).some((v) => typeof v === 'string' && v.includes('api.crisp.chat'))) {
    for (const key of ['url.path', 'http.target']) {
      if (typeof Reflect.get(out, key) === 'string') Reflect.set(out, key, '/[redacted]');
    }
  }
  return out;
}

/**
 * C-636-5: trace transactions are not error events, so beforeSend never sees
 * them. Incoming spans carry the request URL with its query string (a
 * `?token=` download link is a live bearer credential) and outgoing HTTP
 * spans carry signed storage URLs. Strip every query string and fragment
 * from URL attributes, HTTP span descriptions, the transaction name and the
 * request block; drop query attributes outright. Returns a copy.
 */
export function scrubTransactionEvent<T extends SentryTransactionEvent>(event: T): T {
  const out: T = { ...event };
  if (typeof out.transaction === 'string') {
    out.transaction = redactCrispPath(withoutQuery(out.transaction));
  }
  if (out.request) {
    const request = { ...out.request };
    delete request.query_string;
    if (typeof request.url === 'string') request.url = withoutQuery(request.url);
    out.request = request;
  }
  if (out.contexts?.trace) {
    out.contexts = {
      ...out.contexts,
      trace: { ...out.contexts.trace, data: scrubSpanData(out.contexts.trace.data) },
    };
  }
  if (out.spans) {
    out.spans = out.spans.map((span) => ({
      ...span,
      data: scrubSpanData(span.data) ?? span.data,
      description:
        typeof span.description === 'string' && (span.op ?? '').startsWith('http')
          ? redactCrispPath(withoutQuery(span.description))
          : span.description,
    }));
  }
  return out;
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
    // B-918-2: fetch breadcrumbs ride along on transactions; drop Crisp paths.
    beforeBreadcrumb(breadcrumb) {
      const url: unknown = breadcrumb.data?.url;
      if (typeof url !== 'string') return breadcrumb;
      return { ...breadcrumb, data: { ...breadcrumb.data, url: redactCrispPath(url) } };
    },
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
      const tags: NonNullable<Sentry.ErrorEvent['tags']> = {};
      for (const key of [
        'request_id',
        'http.method',
        'http.path',
        'service',
        'runtime',
        'environment',
        'release',
      ]) {
        if (event.tags?.[key] !== undefined) tags[key] = event.tags[key];
      }
      // C-636-4: application-owned machine codes (e.g. DATA_EXPORT_*,
      // STORAGE_TIMEOUT) and stage names, only when they look like a code.
      for (const key of ['code', 'stage']) {
        const value = event.tags?.[key];
        if (typeof value === 'string' && SAFE_CODE_TAG.test(value)) tags[key] = value;
      }
      // KEYS-READY: exception and message text still pass, minus any Stripe
      // or Supabase key value that an error message happened to carry.
      const scrub = (text: string | undefined) =>
        text === undefined ? undefined : redactStripeSecretValues(text);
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
          values: event.exception.values?.map((item) => ({ ...item, value: scrub(item.value) })),
        },
        message: scrub(event.message),
        logentry: event.logentry && { ...event.logentry, message: scrub(event.logentry.message) },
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
