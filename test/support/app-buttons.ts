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

/** [device, what its browser says, the buttons it gets in order] */
export const DEVICES: Array<[string, string | undefined, Shown[]]> = [
  [
    'an iPhone',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    ['ios'],
  ],
  [
    'an Android phone',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/129.0 Mobile Safari/537.36',
    ['android'],
  ],
  [
    'a computer',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/129.0 Safari/537.36',
    ['ios', 'android'],
  ],
  ['a browser that does not say what it is', undefined, ['ios', 'android']],
];

/** Address and words of every big button that leads to the app, in the order of the page. */
export function appButtons(html: string): Array<[string, string]> {
  return [...html.matchAll(/<a class="btn" href="([^"]*)">([^<]*)<\/a>/g)].map((m) => [m[1], m[2]]);
}
