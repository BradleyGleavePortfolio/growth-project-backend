// STORE-LINKS-2-BE - the buttons that lead to the app on the page after paying
// and on the confirmed page, and the devices they depend on.
export type Shown = 'ios' | 'android';

export const BUTTON: Record<Shown, string> = {
  ios: 'Download on the App Store',
  android: 'Download for Android',
};
export const LISTING: Record<Shown, string> = {
  ios: 'https://apps.apple.com/us/app/the-growth-project/id6765847915',
  android: 'https://play.google.com/store/apps/details?id=com.growthproject.app',
};
/** Stands above every way to pay, and with the button to the app on an Android phone, while Google Play has no listing. */
export const IPHONE_ONLY = 'TGP Fitness is on iPhone for now.';

/** [device, what its browser says, the buttons it gets in order once both apps have a listing] */
export const DEVICES: Array<[string, string | undefined, Shown[]]> = [
  [
    'an iPhone',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    ['ios'],
  ],
  [
    'an iPad',
    'Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 Version/12.1 Mobile/15E148 Safari/604.1',
    ['ios'],
  ],
  [
    'an Android phone',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/129.0 Mobile Safari/537.36',
    ['android'],
  ],
  [
    'an Android tablet',
    'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/129.0 Safari/537.36',
    ['android'],
  ],
  [
    'a computer',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/129.0 Safari/537.36',
    ['ios', 'android'],
  ],
  ['a browser that does not say what it is', undefined, ['ios', 'android']],
];

/** [what Google Play holds, PLAY_STORE_URL]: every one of them means that there is no Android app to offer. */
export const NO_ANDROID_APP: Array<[string, string | undefined]> = [
  ['not set', undefined],
  ['our own page', 'https://app.trygrowthproject.com/download/android'],
  ['cut', 'https://play.google.com/store/apps/details?id=com.growthproject'],
  ["another company's app", 'https://play.google.com/store/apps/details?id=com.example.other'],
  ['another host', 'https://play.gogle.com/store/apps/details?id=com.growthproject.app'],
];

/** Address and words of every big button that leads to the app, in the order of the page. */
export function appButtons(html: string): Array<[string, string]> {
  return [...html.matchAll(/<a class="btn" href="([^"]*)">([^<]*)<\/a>/g)].map((m) => [m[1], m[2]]);
}

/** The way to the app as a person reads it: the line, if it is there, and the buttons, in the order of the page. */
export function wayToTheApp(html: string): Array<string | [string, string]> {
  const parts = html.matchAll(
    /<p class="note">(TGP Fitness is on [^<]*)<\/p>|<a class="btn" href="([^"]*)">([^<]*)<\/a>/g,
  );
  return [...parts].map((m) => m[1] ?? [m[2], m[3]]);
}

/** Without an Android app: the iPhone button for everybody, on an Android device with the line right above it. */
export function iphoneOnly(shown: Shown[], iphone: string): Array<string | [string, string]> {
  const button: [string, string] = [iphone, BUTTON.ios];
  return shown.join() === 'android' ? [IPHONE_ONLY, button] : [button];
}
