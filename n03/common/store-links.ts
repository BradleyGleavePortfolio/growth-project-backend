/**
 * STORE-LINKS-BE - where the iPhone app and the Android app are. APP_STORE_URL
 * and PLAY_STORE_URL are the only two settings the owner changes on launch
 * day; every email and page gets its address here, and /download/ios and
 * /download/android send a person on once the setting is a real listing, so
 * everything already sent leads to the store too.
 */
export type StorePlatform = 'ios' | 'android';

const PUBLIC_ORIGIN = 'https://app.trygrowthproject.com';
const LISTING_MAX_LENGTH = 2048;
/** /app/id123, /app/a-name/id123, and both after a country (/us/...); id0 is a placeholder. */
const APPLE_LISTING_PATH = /^(\/[a-z]{2})?\/app(\/[^/]+)?\/id[1-9]\d*\/?$/i;
/** An Android package name has at least two parts; one word is a placeholder. */
const ANDROID_PACKAGE = /^[a-z]\w*(\.[a-z]\w*)+$/i;

function httpsUrl(value: string): URL | null {
  if (!/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** The setting when it is an https address, else our own download page on `origin`. */
export function appDownloadUrl(
  platform: StorePlatform,
  setting: string | undefined,
  origin: string = PUBLIC_ORIGIN,
): string {
  const value = (setting ?? '').trim();
  return httpsUrl(value) ? value : `${origin}/download/${platform}`;
}

/**
 * The setting when it is a real listing on that platform's own store, else
 * null. Host and path are compared on the parsed address. Our own page is on
 * another host, so a download page can never send a person back to itself.
 */
export function storeListing(platform: StorePlatform, setting: string | undefined): string | null {
  const value = (setting ?? '').trim();
  const url = value.length <= LISTING_MAX_LENGTH ? httpsUrl(value) : null;
  if (!url) return null;
  const real =
    platform === 'ios'
      ? url.host === 'apps.apple.com' && APPLE_LISTING_PATH.test(url.pathname)
      : url.host === 'play.google.com' &&
        url.pathname === '/store/apps/details' &&
        ANDROID_PACKAGE.test(url.searchParams.get('id') ?? '');
  return real ? url.href : null;
}
