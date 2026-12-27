import { StripeConnectApiError } from './stripe-connect-api.service';

// STRIPE-READY-BE (owner list item 23, #ALM-E130): the one place that decides
// where Stripe sends a coach after Express onboarding (return) and when the
// single-use link has expired (refresh). The boot check (ConnectModule) and
// both link routes (ConnectService.createOnboardingLink, and the Get paid
// route through CoachConnectService) read this, and nothing else.
//
//   1. An explicit STRIPE_CONNECT_RETURN_URL / STRIPE_CONNECT_REFRESH_URL wins,
//      but only as an https URL; any other value is refused (never sent to
//      Stripe and never replaced by the built one).
//   2. Unset: built from the Fly app name, which Fly sets on every machine
//      (FLY_APP_NAME): https://<app>.fly.dev + the path of the landing page
//      that serves it (ConnectOnboardingReturnController under the global
//      "api" prefix in main.ts). The owner sets nothing.
//   3. Neither: today's 503 configuration_missing, word for word.
//
// No value is echoed in an error or a log line.
export const CONNECT_ONBOARDING_RETURN_PATH = '/api/v1/connect/onboarding/return';
export const CONNECT_ONBOARDING_REFRESH_PATH = '/api/v1/connect/onboarding/refresh';

export type ConnectOnboardingUrlName = 'STRIPE_CONNECT_REFRESH_URL' | 'STRIPE_CONNECT_RETURN_URL';

export type ConnectOnboardingUrl =
  | { ok: true; url: string; source: 'setting' | 'fly_app_name' }
  | { ok: false; problem: 'missing' | 'not_https' };

// A Fly app name: lowercase letters, digits and hyphens, no leading or
// trailing hyphen (so it is one DNS label under fly.dev).
const FLY_APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isHttpsUrl(raw: string): boolean {
  if (/\s/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname.length > 0;
  } catch {
    return false;
  }
}

export function resolveConnectOnboardingUrl(
  name: ConnectOnboardingUrlName,
  env: NodeJS.ProcessEnv = process.env,
): ConnectOnboardingUrl {
  const set = (env[name] ?? '').trim();
  if (set) {
    return isHttpsUrl(set)
      ? { ok: true, url: set, source: 'setting' }
      : { ok: false, problem: 'not_https' };
  }
  const app = (env.FLY_APP_NAME ?? '').trim();
  if (!FLY_APP_NAME_RE.test(app)) return { ok: false, problem: 'missing' };
  const path =
    name === 'STRIPE_CONNECT_RETURN_URL'
      ? CONNECT_ONBOARDING_RETURN_PATH
      : CONNECT_ONBOARDING_REFRESH_PATH;
  return { ok: true, url: `https://${app}.fly.dev${path}`, source: 'fly_app_name' };
}

export function connectOnboardingUrlError(
  name: ConnectOnboardingUrlName,
  problem: 'missing' | 'not_https',
): StripeConnectApiError {
  if (problem === 'missing') {
    return new StripeConnectApiError(
      `${name} is unset — Stripe Connect onboarding links cannot be issued. Set it in env (mobile deep link or HTTPS URL).`,
      503,
      'configuration_missing',
      'configuration_error',
    );
  }
  return new StripeConnectApiError(
    `${name} is not an https URL — Stripe Connect onboarding links cannot be issued. Set an https URL, or unset it so the server builds it from FLY_APP_NAME.`,
    503,
    'configuration_invalid',
    'configuration_error',
  );
}

/** Both addresses, or the 503 for the first one that cannot be resolved (refresh first, as before). */
export function requireConnectOnboardingUrls(env: NodeJS.ProcessEnv = process.env): {
  refreshUrl: string;
  returnUrl: string;
} {
  const refresh = resolveConnectOnboardingUrl('STRIPE_CONNECT_REFRESH_URL', env);
  if (!refresh.ok) throw connectOnboardingUrlError('STRIPE_CONNECT_REFRESH_URL', refresh.problem);
  const ret = resolveConnectOnboardingUrl('STRIPE_CONNECT_RETURN_URL', env);
  if (!ret.ok) throw connectOnboardingUrlError('STRIPE_CONNECT_RETURN_URL', ret.problem);
  return { refreshUrl: refresh.url, returnUrl: ret.url };
}
