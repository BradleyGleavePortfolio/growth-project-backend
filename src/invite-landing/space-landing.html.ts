import type { PublicSpacePreview } from '../community/public-spaces/community-public-preview.service';
import {
  buildAndroidIntentUrl,
  escapeAttr,
  escapeHtml,
  type LandingPlatform,
} from './invite-landing.service';

/**
 * COMMUNITY-PUBLIC-PREVIEW-BE: the page a public space link opens in a browser (GET /s/:token), drawn to S2_p2_web
 * (planning/MOCKUP3/C6CHAT-S-V2, picked): the deep space header (Public space, member count, name, the coach card),
 * the description, the store button first on each phone, then Open in TGP, the free-to-join line, and one post of the
 * coach with its reply count: the pinned one, marked "Pinned" (PIN-PUBLIC-BE), or else the newest. It carries only what
 * the JSON preview carries (no member's name or words).
 * Inline CSS and SVG only: the route's CSP allows nothing else but https images.
 */
export type SpaceLandingLinks = {
  token: string;
  app_store_url: string;
  play_store_url: string;
  /** ANDROID-INVITE-BE: play_store_url is our page with the steps, not the store. */
  android_by_invite?: boolean;
  android_package: string;
  platform: LandingPlatform;
  nonce: string;
};

const GLOBE =
  '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/></svg>';
const LOCK =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

const plural = (n: number, one: string, many: string) =>
  n === 1 ? one : many.replace('{n}', String(n));

function avatar(coach: PublicSpacePreview['coach'], cls: string): string {
  const photo = coach.photo_url?.trim() ?? '';
  return /^https:\/\//i.test(photo)
    ? `<img class="${cls}" src="${escapeAttr(photo)}" alt="" />`
    : `<span class="${cls}" aria-hidden="true">${escapeHtml(coach.initial)}</span>`;
}

export function renderSpaceLanding(view: PublicSpacePreview, links: SpaceLandingLinks): string {
  const { space, coach } = view;
  const appStore = `<a class="btn primary" href="${escapeAttr(links.app_store_url)}" rel="noopener">Get TGP on the App Store</a>`;
  const play = (cls: string) =>
    `<a class="btn ${cls}" href="${escapeAttr(links.play_store_url)}" rel="noopener">${links.android_by_invite ? 'Get TGP for Android' : 'Get TGP on Google Play'}</a>`;
  const open = (href: string) =>
    `<a class="btn outline" href="${escapeHtml(href)}">Open in TGP</a>`;
  const actions =
    links.platform === 'ios'
      ? appStore + open(`tgp://s/${encodeURIComponent(links.token)}`)
      : links.platform === 'android'
        ? play('primary') +
          open(buildAndroidIntentUrl(links.token, links.android_package, links.play_store_url, 's'))
        : appStore + play('outline');
  const line = [coach.role_line, coach.business_name]
    .filter((s) => s?.trim())
    .map((s) => escapeHtml(s ?? ''));
  const post = view.posts[0];
  const latest = post
    ? `
  <section class="from" aria-label="From ${escapeHtml(coach.first_name)}">
    <h2>From ${escapeHtml(coach.first_name)}</h2>
    <article class="post">
      ${avatar(coach, 'av small')}
      <div>
        <p class="who"><b>${escapeHtml(coach.first_name)}</b> <span class="tag">Coach</span>${post.pinned ? ' <span class="when">Pinned</span>' : ''}</p>
        ${post.title ? `<p class="title">${escapeHtml(post.title)}</p>` : ''}
        <p class="text">${escapeHtml(post.text)}</p>
        ${post.reply_count > 0 ? `<p class="locked">${LOCK}${escapeHtml(plural(post.reply_count, '1 reply. Join to read it.', '{n} replies. Join to read them.'))}</p>` : ''}
      </div>
    </article>
  </section>`
    : '';
  return document(
    escapeHtml(space.name),
    links.nonce,
    `
  <header class="head">
    <p class="kicker"><span class="pub">${GLOBE}Public space</span> <span>${escapeHtml(plural(space.member_count, '1 member', '{n} members'))}</span></p>
    <h1>${escapeHtml(space.name)}</h1>
    <div class="coach">
      ${avatar(coach, 'av')}
      <div><p class="name">${escapeHtml(coach.first_name)}</p>${line.length ? `<p class="line">${line.join(' &middot; ')}</p>` : ''}</div>
    </div>
  </header>
  <main class="body">
    ${space.description ? `<p class="desc">${escapeHtml(space.description)}</p>` : ''}
    <div class="actions">${actions}</div>
    <p class="note">Joining is free. Members see first names only.</p>${latest}
  </main>`,
  );
}

/** The one page for every link that opens nothing (PPV-3, PPV-4): it never says which, or that a space existed. */
export function renderSpaceInvalid(nonce: string): string {
  return document(
    "This link doesn't work",
    nonce,
    `
  <main class="body gone">
    <h1>This link doesn't work</h1>
    <p class="desc">The coach may have reset it, or the space has closed. Ask whoever shared it for a new link.</p>
  </main>`,
  );
}

function document(title: string, nonce: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex,nofollow" />
<title>${title}</title>
<style nonce="${nonce}">
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { background: #FFFDF8; color: #1A1A18; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.45; }
  p { margin: 0; }
  .head { background: #1C3023; color: #FBF7F0; padding: 24px max(20px, calc((100% - 528px) / 2)) 20px; }
  .kicker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13.5px; color: #B8CCBF; }
  .pub { display: inline-flex; align-items: center; gap: 4px; padding: 0 8px; font-size: 12px; font-weight: 600; color: #FBF7F0; }
  .pub svg { color: #A3C46A; }
  h1 { margin: 12px 0; font-family: "Cormorant Garamond", Cormorant, Georgia, "Times New Roman", serif; font-weight: 600; font-size: 30px; line-height: 1.12; overflow-wrap: anywhere; }
  .gone h1 { color: #1A1A18; }
  .coach { display: flex; align-items: center; gap: 12px; }
  .av { flex: none; width: 44px; height: 44px; border-radius: 12px; background: #2C4A36; color: #D4B96B; box-shadow: inset 0 0 0 1px #3A5C46; display: inline-flex; align-items: center; justify-content: center; font-family: "Cormorant Garamond", Cormorant, Georgia, serif; font-weight: 600; font-size: 26px; object-fit: cover; }
  .av.small { width: 36px; height: 36px; border-radius: 12px; font-size: 21px; }
  .name { font-weight: 700; font-size: 16px; }
  .line { color: #B8CCBF; font-size: 13.5px; }
  .body { padding: 16px; max-width: 560px; margin: 0 auto; }
  .desc { font-size: 15px; color: #3D3D3A; margin-bottom: 12px; overflow-wrap: anywhere; }
  .actions { display: grid; gap: 12px; }
  .btn { display: flex; align-items: center; justify-content: center; min-height: 52px; padding: 12px 16px; border-radius: 12px; font-weight: 700; font-size: 16px; text-decoration: none; text-align: center; }
  .primary { background: #2C4A36; color: #FBF7F0; }
  .outline { background: #FFFDF8; color: #2C4A36; box-shadow: inset 0 0 0 1.5px #2C4A36; }
  .note { margin-top: 12px; text-align: center; font-size: 13px; color: #5A5A56; }
  .from { margin-top: 20px; }
  h2 { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; color: #3A5C46; }
  .post { display: flex; gap: 10px; align-items: flex-start; }
  .who { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 15px; }
  .tag { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 12px; background: #1C3023; color: #D4B96B; font-size: 11px; font-weight: 600; }
  .when { font-size: 12px; color: #5A5A56; }
  .title { font-weight: 700; font-size: 15px; margin-top: 2px; }
  .text { font-size: 15px; margin-top: 2px; white-space: pre-line; overflow-wrap: anywhere; }
  .locked { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 13px; color: #5A5A56; }
  .locked svg { flex: none; color: #4D7059; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}
