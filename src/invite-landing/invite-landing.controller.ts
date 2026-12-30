import { Controller, Get, Headers, HttpStatus, Param, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { randomBytes } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import {
  androidPackageName,
  appDownloadUrl,
  downloadPageUrl,
  storeInvite,
} from '../common/store-links';
import { renderAndroidInvite } from '../public-pages/android-invite.html';
import { InviteLandingService, landingPlatformFromUserAgent } from './invite-landing.service';
import { LoginThrottleResetService, extractIp } from '../throttler/login-throttle-reset.service';

// Public, server-rendered landing for `/join/:code` and `/invite/:code`.
//
// Mounted OUTSIDE the `/api` global prefix (see main.ts setGlobalPrefix
// `exclude`) so the URLs match the mobile app's universal-link config:
//   https://app.tgp.com/join/GP-A1B2C3   →  HTML landing
//   tgp://join/GP-A1B2C3                 →  app deep link (handled in-app)
//   /api/invite/:code/preview            →  JSON preview (existing route in
//                                           InviteCodesController; unchanged)
//
// The HTML route validates the code via the same preview service the JSON
// route uses and renders a quiet-luxury success page or a generic "invite
// unavailable" page. We intentionally do NOT distinguish between not-found
// / revoked / paused / canceled in the HTML — confirming "this code existed
// once" to a stranger is a small but real privacy leak.
@ApiTags('invite-landing')
@Controller()
export class InviteLandingController {
  constructor(
    private landing: InviteLandingService,
    // A7 — per-address limit on wrong invite-code guesses (public lookups).
    private inviteGuess: LoginThrottleResetService,
  ) {}

  // ----- HTML landing pages -----------------------------------------

  @Public()
  @Get('join/:code')
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async joinHtml(
    @Param('code') code: string,
    @Res() res: Response,
    @Headers('user-agent') userAgent?: string,
    @Req() req?: Record<string, unknown>,
  ) {
    return this.renderLanding(code, res, userAgent, extractIp(req));
  }

  // /invite/:code is the alternate canonical landing — same renderer,
  // mounted so QR codes / printed invites can use either path without a
  // redirect (a redirect would round-trip through the CDN and feel sluggish).
  @Public()
  @Get('invite/:code')
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async inviteHtml(
    @Param('code') code: string,
    @Res() res: Response,
    @Headers('user-agent') userAgent?: string,
    @Req() req?: Record<string, unknown>,
  ) {
    return this.renderLanding(code, res, userAgent, extractIp(req));
  }

  // ANDROID-INVITE-BE - /download/android as the invite page leads there: the
  // same steps, with the coach's name and the code still in sight. Looked up
  // and limited exactly like the invite page. Without an invite test, or with
  // a code that opens nothing, /download/android answers.
  @Public()
  @Get('download/android/:code')
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async androidSteps(
    @Param('code') code: string,
    @Res() res: Response,
    @Req() req?: Record<string, unknown>,
  ) {
    const invite = storeInvite(process.env.PLAY_STORE_URL);
    const preview = invite ? await this.lookUp(code, extractIp(req)) : null;
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (!invite || !preview) {
      res.redirect(HttpStatus.FOUND, '/download/android');
      return;
    }
    const nonce = landingNonce();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', landingCsp(nonce, 'data:'));
    res.status(HttpStatus.OK).send(
      renderAndroidInvite(invite, {
        coach_name: preview.coach_name,
        business_name: preview.business_name,
        code,
        nonce,
      }),
    );
  }

  // ----- shared renderer --------------------------------------------

  /** The coach behind a code that works, else null. Counts a miss against the address. */
  private async lookUp(code: string, ip: string) {
    // Length-bound the param before going to the database. The DTO layer
    // doesn't run on path params, so guard here to make brute-force
    // enumeration of garbage strings cheap to reject.
    if (!code || code.length > 32 || code.length < 3) return null;
    const preview = await this.inviteGuess.guardInviteCodeLookup(
      ip,
      () => this.landing.preview(code),
      (r) => !r.valid,
    );
    return preview.valid ? preview : null;
  }

  private async renderLanding(
    code: string,
    res: Response,
    userAgent: string | undefined,
    ip: string,
  ) {
    const preview = await this.lookUp(code, ip);
    if (!preview) {
      this.respondInvalid(res);
      return;
    }

    const base = process.env.PUBLIC_INVITE_BASE_URL || 'https://app.trygrowthproject.com/join';
    // tgp:// is the custom scheme the app registers; it opens the installed
    // app on CreateAccount with the code filled in (or stores the code for a
    // signed-in user). The universal link (base/<code>) is the URL coaches
    // share; when a visitor sees this page the OS already declined to open
    // the app for it, so it is not offered again as a button (B-LINKS-123).
    const deepLink = `tgp://join/${code}`;
    // Without a usable setting both buttons lead to our own download pages on
    // the same host, which send a person on once the listing is set.
    const origin = publicOrigin(base);
    const appStore = appDownloadUrl('ios', process.env.APP_STORE_URL, origin);
    // ANDROID-INVITE-BE - by Google's invite test: our page with the steps, which keeps the coach and the code.
    const byInvite = storeInvite(process.env.PLAY_STORE_URL) !== null;
    const playStore = byInvite
      ? `${downloadPageUrl('android', origin)}/${encodeURIComponent(code)}`
      : appDownloadUrl('android', process.env.PLAY_STORE_URL, origin);
    const androidPackage = androidPackageName();
    const nonce = landingNonce();

    const html = this.landing.renderValid({
      code,
      coach_name: preview.coach_name,
      business_name: preview.business_name,
      accent_color: preview.branding.accent_color,
      logo_url: preview.branding.logo_url,
      deep_link_url: deepLink,
      app_store_url: appStore,
      play_store_url: playStore,
      android_by_invite: byInvite,
      android_package: androidPackage,
      platform: landingPlatformFromUserAgent(userAgent),
      nonce,
    });

    // No-cache: the underlying CoachProfile (paused / canceled / branding)
    // can change at any moment and we never want a stale "Open in app"
    // button to point a brand-new client at a paused coach. The page is
    // small (<3 KB gz), so paying the round-trip per visit is fine.
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Vary', 'User-Agent');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', landingCsp(nonce));
    res.status(HttpStatus.OK).send(html);
  }

  private respondInvalid(res: Response) {
    const webSignup =
      process.env.PUBLIC_WEB_SIGNUP_URL ||
      process.env.PUBLIC_INVITE_BASE_URL ||
      'https://app.trygrowthproject.com/join';
    const nonce = landingNonce();
    const html = this.landing.renderInvalid({ web_signup_url: webSignup, nonce });
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', landingCsp(nonce));
    // 404 is the right shape for "this resource is not currently available
    // to you" — it covers not-found, revoked, expired, and paused/canceled
    // coaches without leaking which of those it was.
    res.status(HttpStatus.NOT_FOUND).send(html);
  }
}

// Origin of the public invite host (PUBLIC_INVITE_BASE_URL without /join).
function publicOrigin(base: string): string {
  try {
    return new URL(base).origin;
  } catch {
    return 'https://app.trygrowthproject.com';
  }
}

// Route-level CSP (helmet's global CSP is off; same shape as the pay page):
// the one inline script (Copy code) and the inline style run only with this
// response's nonce, nothing loads from elsewhere except https logo images.
function landingNonce(): string {
  return randomBytes(16).toString('base64');
}

export function landingCsp(nonce: string, images = "'self' https:"): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `img-src ${images}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
