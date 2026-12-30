/**
 * STORE-LINKS-BE - where the iPhone app and the Android app are. APP_STORE_URL
 * and PLAY_STORE_URL are the only two settings that say so; every page gets its
 * address here, and /download/ios and /download/android send a person on once
 * the setting is a real listing, so everything already sent leads to the store
 * too.
 * ANDROID-INVITE-BE - PLAY_STORE_URL may also hold Google's invite link of this
 * app: then /download/android is our own page with the steps (storeInvite).
 */
export type StorePlatform = 'ios' | 'android';

const PUBLIC_ORIGIN = 'https://app.trygrowthproject.com';
const LISTING_MAX_LENGTH = 2048;
/** The iPhone app's number in the App Store. It is public and never changes. */
const APPLE_APP_ID = '6765847915';
/** /app/id123, /app/a-name/id123, and both after a country (/us/...); the number decides. */
const APPLE_LISTING_PATH = new RegExp(`^(/[a-z]{2})?/app(/[^/]+)?/id${APPLE_APP_ID}/?$`, 'i');
/** Google also writes the app's name after `details`; the id in the query decides. */
const GOOGLE_LISTING_PATH = /^\/store\/apps\/details(\/[^/]+)?\/?$/;
/** Google's internal test: a long number of its own that does not name the app. Fewer digits: it was cut. */
const GOOGLE_INTERNAL_TEST_PATH = /^\/apps\/internaltest\/\d{15,25}\/?$/;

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
 * What a page links to: the setting when it is this app's listing, else our own
 * download page on `origin`. No other address is used, whatever its host: a
 * typing error must not send a person to a stranger's site.
 */
export function appDownloadUrl(
  platform: StorePlatform,
  setting: string | undefined,
  origin: string = PUBLIC_ORIGIN,
): string {
  const value = (setting ?? '').trim();
  return storeListing(platform, value) ? value : downloadPageUrl(platform, origin);
}

function settingUrl(setting: string | undefined): URL | null {
  const value = (setting ?? '').trim();
  return value.length <= LISTING_MAX_LENGTH ? httpsUrl(value) : null;
}

/**
 * The setting when it is this app's listing on that platform's own store, else
 * null: the one place that answers "can this phone get the app from its store".
 * Host, path and id are compared on the parsed address. Our own page is on
 * another host, so a download page can never send a person back to itself.
 */
export function storeListing(platform: StorePlatform, setting: string | undefined): string | null {
  const url = settingUrl(setting);
  if (!url) return null;
  const real =
    platform === 'ios'
      ? url.host === 'apps.apple.com' && APPLE_LISTING_PATH.test(url.pathname)
      : url.host === 'play.google.com' &&
        GOOGLE_LISTING_PATH.test(url.pathname) &&
        url.searchParams.getAll('id').join() === androidPackageName();
  return real ? url.href : null;
}

/**
 * PLAY_STORE_URL when it is Google's invite link of this app, else null: the internal test (apps/internaltest/<number>)
 * or the closed test (apps/testing/<package>). Only people on the list can install from it, so no page links to it
 * but our own page with the steps, /download/android.
 */
export function storeInvite(setting: string | undefined): string | null {
  const url = settingUrl(setting);
  if (url?.host !== 'play.google.com') return null;
  const closedTest = `/apps/testing/${androidPackageName()}`;
  const real =
    GOOGLE_INTERNAL_TEST_PATH.test(url.pathname) || url.pathname.replace(/\/$/, '') === closedTest;
  return real ? url.href : null;
}

/** Is there an Android app to offer at all: in Google Play, or by its invite. Our page /download/android leads on to both. */
export function hasAndroidApp(setting: string | undefined): boolean {
  return Boolean(storeListing('android', setting) ?? storeInvite(setting));
}

/** The start-up warning for a setting that is neither our own page nor the listing. Never holds the value. */
export function storeSettingWarning(platform: StorePlatform, value: string): string | null {
  const page = downloadPageUrl(platform);
  if (httpsUrl(value.trim())?.href.replace(/\/$/, '') === page) return null;
  if (storeListing(platform, value)) return null;
  if (platform === 'android' && storeInvite(value)) return null;
  const store = platform === 'ios' ? 'the App Store' : "Google Play or Google's invite link of it";
  return `neither ${page} nor this app's listing in ${store}, so /download/${platform} sends nobody to the store. Set one of the two.`;
}
