/**
 * STORE-LINKS-BE - where the iPhone app and the Android app are. APP_STORE_URL
 * and PLAY_STORE_URL are the only two settings the owner changes on launch
 * day; every page gets its address here, and /download/ios and
 * /download/android send a person on once the setting is a real listing, so
 * everything already sent leads to the store too.
 */
export type StorePlatform = 'ios' | 'android';

const PUBLIC_ORIGIN = 'https://app.trygrowthproject.com';
const LISTING_MAX_LENGTH = 2048;
/** /app/id123, /app/a-name/id123, and both after a country (/us/...); id0 is a placeholder. */
const APPLE_LISTING_PATH = /^(\/[a-z]{2})?\/app(\/[^/]+)?\/id[1-9]\d*\/?$/i;
/** Google also writes the app's name after `details`; the id in the query decides. */
const GOOGLE_LISTING_PATH = /^\/store\/apps\/details(\/[^/]+)?\/?$/;
/** On these hosts an address is this app's listing or a mistake. */
const STORE_HOSTS = ['apps.apple.com', 'itunes.apple.com', 'play.google.com'];

/** The Android app's package name, for every page and check that needs it. */
export function androidPackageName(): string {
  return (process.env.ANDROID_PACKAGE_NAME ?? '').trim() || 'com.growthproject.app';
}

function httpsUrl(value: string): URL | null {
  if (!/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** Our own page for the app. It leads on to the store, so it is the one address that is right in an email. */
export function downloadPageUrl(platform: StorePlatform, origin: string = PUBLIC_ORIGIN): string {
  return `${origin}/download/${platform}`;
}

/**
 * The setting when it is an https address, else our own download page on
 * `origin`. On a store's own host only this app's listing counts: a cut or a
 * mistyped store address gives our own page.
 */
export function appDownloadUrl(
  platform: StorePlatform,
  setting: string | undefined,
  origin: string = PUBLIC_ORIGIN,
): string {
  const value = (setting ?? '').trim();
  const host = httpsUrl(value)?.hostname.replace(/\.$/, '');
  const usable = host && (!STORE_HOSTS.includes(host) || storeListing(platform, value));
  return usable ? value : downloadPageUrl(platform, origin);
}

/**
 * The setting when it is this app's listing on that platform's own store, else
 * null. Host, path and id are compared on the parsed address. Our own page is
 * on another host, so a download page can never send a person back to itself.
 */
export function storeListing(platform: StorePlatform, setting: string | undefined): string | null {
  const value = (setting ?? '').trim();
  const url = value.length <= LISTING_MAX_LENGTH ? httpsUrl(value) : null;
  if (!url) return null;
  const real =
    platform === 'ios'
      ? url.host === 'apps.apple.com' && APPLE_LISTING_PATH.test(url.pathname)
      : url.host === 'play.google.com' &&
        GOOGLE_LISTING_PATH.test(url.pathname) &&
        url.searchParams.getAll('id').join() === androidPackageName();
  return real ? url.href : null;
}

/** The start-up warning for a setting that is neither our own page nor the listing. Never holds the value. */
export function storeSettingWarning(platform: StorePlatform, value: string): string | null {
  const page = downloadPageUrl(platform);
  if (httpsUrl(value.trim())?.href.replace(/\/$/, '') === page) return null;
  if (storeListing(platform, value)) return null;
  const store = platform === 'ios' ? 'the App Store' : 'Google Play';
  return `neither ${page} nor this app's listing in ${store}, so /download/${platform} sends nobody to the store. Set one of the two.`;
}
