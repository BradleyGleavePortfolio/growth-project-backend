import { COPY_CODE_JS, escapeHtml } from '../invite-landing/invite-landing.service';
import { SUPPORT_EMAIL, policyFooterLinks } from './trust-pages.html';

/**
 * ANDROID-INVITE-BE: the steps to the Android app while it is open by Google's invite test only (storeInvite). Two
 * routes show it: /download/android (the same for everybody), and /download/android/:code, where a coach's invite page
 * leads and the coach's name and the code stay in sight. It says plainly that this is an early, invited version, and
 * it never forwards by itself: the person reads what Google's pages will show, then taps.
 */
export const ANDROID_INVITE_COPY = {
  app: 'TGP Fitness',
  forAndroid: 'for Android',
  headline: "You're invited",
  toCoach: (coach: string) => `to ${coach}'s coaching`,
  codeLabel: 'Your invite code',
  steps: 'Three steps to the app',
  accountH: 'Use the right Google account',
  account:
    "It's the Google address your coach has on the list. Google Play on this phone has to use the same one.",
  acceptH: (button: string) => `Tap ${button}`,
  accept: "The button below opens Google's page. After you accept, follow its link to Google Play.",
  installH: 'Install TGP Fitness',
  signIn: 'Then open it and sign in with the email you gave your coach.',
  signUp:
    'Then open it, create your account with the email you gave your coach, and enter the code above.',
  button: "Open Google's invite page",
  early:
    "This is the early version, for invited members. Google's page calls it a test, and Google Play may show a temporary name for the app at first. Updates come by themselves.",
  noInvite:
    "If Google's page doesn't show the invite, ask your coach to check the Google address on the list.",
  help: `Need help? Email ${SUPPORT_EMAIL}`,
} as const;

/** What Google's own button says: the closed test has other words than the internal one. */
const googleButton = (inviteUrl: string) =>
  inviteUrl.includes('/apps/testing/') ? 'Become a tester' : 'Accept invite';

/** The app's icon (assets/icon.png of the phone app), 168 px. */
const ICON =
  'data:image/webp;base64,UklGRnoEAABXRUJQVlA4IG4EAADQHACdASqoAKgAPpFGn0slo6MhovLqMLASCWlu3V+vqj1H/6Wu838ZSJdF+UfmpaiPevW2KAH5y9DDQX9GjU1+XChqCtgk1xHW/VFT+YAgP9d8k1/r2bgX5eADoZhFDupWHPt7+62rbHwMuDkZj856e8+pc+K9O84lgC3mxV+z2kWe9t7uokUYl7NccIuaMysBtc2ZA0EHcgwpngpVMQR96eubS8YHIvF32jtFobLyPx8+KiT2E+kyfnkvsLTS4gCqrfWBik5BtOyiAFPpTSMpWOZEa3s/qaJpe+yk66c/33Kc/x/QtjapbBJ62dUqYAD++N3RPZIhs0lOJGF76DgBIu8/5Pm9hIBE4KmWZibTdJz3KhDUFufFwSrV3Duf+ApZHXcm4aaeBAmPRZpL4T1FJeBRiSY3txJc/fjn7Q/bjIdMOB+yd162Tk82xxEa+8C/tNC64tq8vBLE6slrwh8v72kKtx5TojPmTN3gq/B0MRdSQoafLrXHZlGujZMg1PTm2stvbeHMNwFnezjNlKSjkSV3+su+wida5g/WXw9+BLkuXloFyvk94HpkifZPrbWkuD307pYMPpnD2/OuPt83XrfzIiSCn7OkzDwTbQEjLRkHXmauxQDHDYt38L+cBRntu4sE8B3+ku9iwYuPAUBQa4x39cdzqP7/h1Zff9ucsDgXnWlW3u20/Qyd14ZnTeV7+G7hv3Bv5mkdwqMtPcUhX6yMw/qUFmGC5KCfUQx8uKcwiF1MrPKcNUcrWpKPY2uGlZWAc5I4Fz6eDJWsxHOGMzVojPWUHTl9vi1nkxV+9iKXx35/J5KmUcSc0mvkTx8/1c4tx2TFP/eqcBD6KtOEn4U/0FeO6rP1NfYaFlmFOef2gq+53ZJx9IR8us6Y9uzzSR1Dqyyp69Hn57MMvafMHzahjTN3FB2iEHibeT4x90YwL4rVbWxv1ZuTWm4pxytwcMj+UptmLc2KrAVJbI+4Gx2ruuk5sCR5nicr+oB9Jq3SPuKB0UgMLro4PERBtHkk/okFWIPWfPtKmuTJ3nyY562SLLdZp9Ob7mikFnH601rQ6UFTb0V4hEq2at05ii2JaHudPo6lMwYp4YPgoOl4/yvvlCSEM8BD9AnlAeDe9QdjnyiW2P6nJrrEOvt0dFspWK21uiQADUMCi/L7Tp4djg5albWuOxdrgyNtAxCiNLDDhw8h3Urlm3pgGZWAJFFpspHYvTPhlyyFWLmFhe/6cwqUdbArKp09U7zeKtK68hkH2n03+OviRTu/XMxKdFsqSU6PH1EwBxuIm2eC7nD5arQffkeePFm0YH7nmDFE7oAR5qHGIPx8K2Iu9+MS2W1I79GQTmACetgFpzS15sRd6o2H3CJwFJBYQ3Czp1APDePyu7Th6rNIZomBU+YY4ocvsVQH9s6lF7X75L/2l7yVCibzMG885d0r3dDTG3ymMhfP5av6fn7ysyJmRseA+eKLfU6l1ibk4PK44nP6/ePwyheBZmY2HUAAAAAAAAA=';

export interface AndroidInvite {
  coach_name: string;
  business_name: string | null;
  code: string;
  /** The response's CSP nonce: this form has the one script, Copy code. */
  nonce: string;
}

export function renderAndroidInvite(inviteUrl: string, from?: AndroidInvite): string {
  const c = ANDROID_INVITE_COPY;
  const nonce = from ? ` nonce="${escapeHtml(from.nonce)}"` : '';
  const step = (title: string, text: string) =>
    `<li><h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p></li>`;
  const coach = from
    ? `\n  <p class="coach">${escapeHtml(c.toCoach(from.coach_name))}</p>` +
      (from.business_name ? `\n  <p class="biz">${escapeHtml(from.business_name)}</p>` : '')
    : '';
  const code = from
    ? `
  <section class="code">
    <div><p class="label">${c.codeLabel}</p><p class="value" id="invite-code">${escapeHtml(from.code)}</p></div>
    <button type="button" class="copy" id="copy-code" data-done="Copied" aria-live="polite" hidden>Copy code</button>
  </section>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex,nofollow" />
<meta name="theme-color" content="#1C3023" />
<title>${escapeHtml(`${c.headline} - ${c.app} ${c.forAndroid}`)}</title>
<style${nonce}>
  * { box-sizing: border-box; }
  body { margin: 0; background: #FFFDF8; color: #1A1A18; font: 1rem/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; -webkit-text-size-adjust: 100%; }
  h1, h2, h3, p, ol { margin: 0; padding: 0; }
  .head { background: #1C3023; color: #FBF7F0; padding: 1.5rem max(1.25rem, calc((100% - 30rem) / 2)); }
  .app { display: flex; align-items: center; gap: .875rem; }
  .app img { flex: none; width: 3.5rem; height: 3.5rem; border-radius: .875rem; }
  .app p { line-height: 1.35; }
  .app b { display: block; font-weight: 600; font-size: 1.0625rem; }
  .app span { color: #B8CCBF; font-size: .9375rem; }
  h1, .coach { font-family: "Cormorant Garamond", Cormorant, Georgia, "Times New Roman", serif; overflow-wrap: anywhere; }
  h1 { margin-top: 1.25rem; font-weight: 600; font-size: 2.25rem; line-height: 1.12; }
  .coach { margin-top: .25rem; font-size: 1.375rem; line-height: 1.3; color: #D4B96B; }
  .biz { margin-top: .125rem; font-size: .9375rem; color: #B8CCBF; overflow-wrap: anywhere; }
  main { max-width: 32.5rem; margin: 0 auto; padding: 1.25rem 1.25rem 2.5rem; }
  .code { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: 1.5rem; padding: .875rem 1rem; border: 1px solid #DCD5CC; border-radius: 1rem; }
  .label { font-size: .8125rem; color: #5A5A56; }
  .value { font-weight: 600; font-size: 1.25rem; line-height: 1.3; letter-spacing: .03em; overflow-wrap: anywhere; -webkit-user-select: all; user-select: all; }
  .copy { min-height: 2.75rem; padding: .5rem 1rem; background: #FFFDF8; color: #2C4A36; border: 1px solid #2C4A36; border-radius: .75rem; font: inherit; font-size: .9375rem; font-weight: 600; cursor: pointer; }
  .copy[hidden] { display: none; }
  .copy.done { background: #2C4A36; color: #FBF7F0; }
  h2 { font-weight: 600; font-size: .8125rem; letter-spacing: .09em; text-transform: uppercase; color: #3A5C46; }
  ol { list-style: none; counter-reset: n; margin: .875rem 0 1.5rem; }
  li { position: relative; padding: 0 0 1.125rem 2.875rem; counter-increment: n; }
  li::before { content: counter(n); position: absolute; left: 0; top: 0; width: 2rem; height: 2rem; border-radius: 50%; border: 1px solid #D4B96B; color: #2C4A36; display: grid; place-items: center; font-weight: 600; font-size: 1rem; line-height: 1; }
  h3 { font-weight: 600; font-size: 1.0625rem; line-height: 1.4; padding-top: .2rem; }
  li p { margin-top: .125rem; color: #3D3D3A; }
  .btn { display: flex; align-items: center; justify-content: center; min-height: 3.25rem; padding: .75rem 1rem; border-radius: .75rem; background: #2C4A36; color: #FBF7F0; font-weight: 600; text-align: center; text-decoration: none; }
  .btn:focus-visible, .copy:focus-visible { outline: 2px solid #2C4A36; outline-offset: 2px; }
  .early { margin-top: 1.25rem; font-size: .9375rem; color: #3D3D3A; }
  .trouble { margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid #DCD5CC; font-size: .9375rem; color: #3D3D3A; }
  .help, footer a { display: inline-flex; align-items: center; min-height: 2.75rem; color: #2C2C2C; }
  .help { font-size: .9375rem; overflow-wrap: anywhere; }
  footer { margin-top: 1.25rem; font-size: .8125rem; color: #2C2C2C; }
</style>
</head>
<body>
<header class="head">
  <div class="app"><img src="${ICON}" alt="" /><p><b>${c.app}</b><span>${c.forAndroid}</span></p></div>
  <h1>${c.headline}</h1>${coach}
</header>
<main>${code}
  <h2>${c.steps}</h2>
  <ol>
    ${step(c.accountH, c.account)}
    ${step(c.acceptH(googleButton(inviteUrl)), c.accept)}
    ${step(c.installH, from ? c.signUp : c.signIn)}
  </ol>
  <a class="btn" href="${escapeHtml(inviteUrl)}" rel="noopener">${c.button}</a>
  <p class="early">${c.early}</p>
  <p class="trouble">${c.noInvite}</p>
  <a class="help" href="mailto:${SUPPORT_EMAIL}?subject=Android%20app">${c.help}</a>
  <footer>The Growth Project · ${policyFooterLinks()}</footer>
</main>${from ? `\n<script${nonce}>${COPY_CODE_JS}</script>` : ''}
</body>
</html>`;
}
