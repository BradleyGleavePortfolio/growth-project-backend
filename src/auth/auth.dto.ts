import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { normalizeEmail } from './email-normalize';
import { CoachSharingNoticeProperty } from '../consent/coach-sharing-notice';

// SECURITY: DTOs for high-risk auth endpoints that touch the User model and/or
// the `role` field. The global ValidationPipe (src/main.ts) is configured with
// `whitelist: true, forbidNonWhitelisted: true`, so any field not listed here
// is stripped/rejected — preventing mass-assignment on role/coach_id.
// See audit C3/C4.

// Partner launch C13 (owner direction 2026-09-30): anyone who downloads the app
// may self-select client vs coach WHEN CREATING the account. `intended_role`
// is honoured only by the code path that inserts a brand-new User row
// (/auth/register, and /auth/google + /auth/apple on first contact). It is
// ignored for existing accounts, refused on /auth/signup-with-code (a code
// always yields a client), and never touches /auth/become-coach or
// /auth/select-role, so the privilege-escalation hole those endpoints close
// (see auth.service.ts) stays closed. 'client' maps to the `student` role.
export const INTENDED_ROLES = ['client', 'coach'] as const;
export type IntendedRole = (typeof INTENDED_ROLES)[number];

const INTENDED_ROLE_API = {
  enum: INTENDED_ROLES,
  default: 'client',
  description:
    "Role chosen at account creation. 'coach' provisions a coach account with a free/active CoachSubscription. Only applies when this call creates a new account; ignored for existing users.",
} as const;

export class RegisterDto {
  @ApiProperty({ example: 'jane@example.com', format: 'email' })
  @Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value))
  @IsEmail()
  email!: string;

  @ApiProperty({ minLength: 8, example: 'correct horse battery staple' })
  @IsString()
  @MinLength(8)
  password!: string;

  @ApiProperty({ example: 'Jane Doe' })
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiPropertyOptional({ example: '+15555550100' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({ description: 'Signup attribution ref (e.g. importer-extension)' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-z0-9_-]+$/, {
    message: 'ref must be lowercase alphanumeric with dashes/underscores',
  })
  ref?: string;

  @ApiPropertyOptional(INTENDED_ROLE_API)
  @IsOptional()
  @IsIn(INTENDED_ROLES)
  intended_role?: IntendedRole;
}

export class LoginDto {
  @ApiProperty({ example: 'jane@example.com', format: 'email' })
  @Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value))
  @IsEmail()
  email!: string;

  @ApiProperty({ example: 'correct horse battery staple' })
  @IsString()
  password!: string;
}

export class GoogleAuthDto {
  @ApiProperty({
    description: 'Google ID token from the mobile or web SDK.',
    minLength: 10,
  })
  @IsString()
  @MinLength(10)
  token!: string;

  // Honoured only when this exchange creates a new User row (C13).
  @ApiPropertyOptional(INTENDED_ROLE_API)
  @IsOptional()
  @IsIn(INTENDED_ROLES)
  intended_role?: IntendedRole;

  // Optional invite code propagated through the Google OAuth roundtrip. The
  // OAuth provider itself cannot carry it, so the mobile app sends it on the
  // server-side exchange. When present and valid we attach the new user to
  // that coach in the same request (no second /auth/attach-invite-code hop).
  @ApiPropertyOptional({
    description: 'Optional coach invite code attached on the same call.',
    example: 'GP-A1B2C3',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  invite_code?: string;

  // Coach sharing at join (src/consent/coach-sharing-notice.ts).
  @CoachSharingNoticeProperty()
  coach_sharing_notice?: string;

  // #ALM-E109: false asks whether an account exists without creating one.
  @ApiPropertyOptional({
    description: 'false: answer account_exists and create nothing. Default true.',
  })
  @IsOptional()
  @IsBoolean()
  create_account?: boolean;
}

// Partner launch C02 — the mobile Sign in with Apple body (growth-project-mobile
// src/utils/appleAuth.ts + src/services/api.ts appleAuth) is:
//   { identity_token, authorization_code?, email?, full_name?: {given_name, family_name}, invite_code? }
// while older clients send { token, full_name?: string, invite_code?, raw_nonce? }.
// The global ValidationPipe runs with forbidNonWhitelisted, so every field the
// app sends MUST be declared here or the whole request is a 400. Both shapes
// are accepted; `resolveAppleIdentityToken()` picks the JWT the verifier uses.
// Token verification itself (AppleVerifierService + Supabase signInWithIdToken)
// is unchanged — this is a body-contract fix only.

/** Mobile sends full_name as an object on first authorization; normalise to a string. */
export function normalizeAppleFullName(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as { given_name?: unknown; family_name?: unknown };
    const parts = [v.given_name, v.family_name]
      .filter((p): p is string => typeof p === 'string')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  return undefined;
}

/** Empty strings from the SDK (`email: ''`) are treated as absent. */
function emptyToUndefined(value: unknown): unknown {
  return typeof value === 'string' && value.trim().length === 0 ? undefined : value;
}

export class AppleAuthDto {
  @ApiPropertyOptional({
    description:
      'Apple identity token (JWT) issued by Sign in with Apple. Legacy field name; equivalent to `identity_token`. At least one of the two is required.',
    minLength: 10,
  })
  @ValidateIf((o: AppleAuthDto) => o.identity_token === undefined || o.token !== undefined)
  @IsString()
  @MinLength(10)
  token?: string;

  @ApiPropertyOptional({
    description:
      'Apple identity token (JWT) as sent by the current mobile build. Alias of `token`; at least one of the two is required.',
    minLength: 10,
  })
  @ValidateIf((o: AppleAuthDto) => o.token === undefined || o.identity_token !== undefined)
  @IsString()
  @MinLength(10)
  identity_token?: string;

  // Accepted so the mobile body validates. The server does not exchange it —
  // session minting uses the identity token via Supabase, which is the
  // existing, audited verification path.
  @ApiPropertyOptional({
    description:
      'Apple authorization code from the SDK. Accepted for contract compatibility; not used server-side.',
    maxLength: 2048,
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  authorization_code?: string;

  // Accepted so the mobile body validates. NEVER trusted: the account email
  // comes from the verified identity token / Supabase user, not the body.
  @ApiPropertyOptional({
    description:
      'Email reported by the Apple SDK. Accepted for contract compatibility; the server uses the email inside the verified identity token instead.',
    format: 'email',
    maxLength: 320,
  })
  @Transform(({ value }) => emptyToUndefined(value))
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  email?: string;

  // Apple only returns the user's full_name on the FIRST authorization, in the
  // SDK response — never inside the identity token. The mobile app must pass
  // it through on that first call so the server can persist it; subsequent
  // logins omit the field. Accepts a plain string OR the SDK object
  // { given_name, family_name }; the object is normalised to "Given Family".
  @ApiPropertyOptional({
    description:
      "User's full name from the Apple SDK's first-authorization response, either as a string or as { given_name, family_name } (normalised to a string). Apple does not include this in the identity token, so mobile must forward it explicitly on first contact.",
    example: 'Jane Doe',
    maxLength: 200,
  })
  @Transform(({ value }) => normalizeAppleFullName(value))
  @IsOptional()
  @IsString()
  @MaxLength(200)
  full_name?: string;

  // Optional invite code propagated through the Apple OAuth roundtrip. The
  // OAuth provider itself cannot carry it, so the mobile app sends it on the
  // server-side exchange. When present and valid we attach the new user to
  // that coach in the same request (no second /auth/attach-invite-code hop).
  @ApiPropertyOptional({
    description: 'Optional coach invite code attached on the same call.',
    example: 'GP-A1B2C3',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  invite_code?: string;

  // Coach sharing at join (src/consent/coach-sharing-notice.ts).
  @CoachSharingNoticeProperty()
  coach_sharing_notice?: string;

  // Honoured only when this exchange creates a new User row (C13).
  @ApiPropertyOptional(INTENDED_ROLE_API)
  @IsOptional()
  @IsIn(INTENDED_ROLES)
  intended_role?: IntendedRole;

  // Raw nonce generated by the mobile client for this Sign in with Apple
  // attempt. Apple embeds sha256(raw_nonce) in the identity token.
  // The server re-hashes and compares before issuing a session.
  // Optional during migration — clients that do not yet send a nonce are
  // accepted but flagged; future enforcement should make this required.
  @ApiPropertyOptional({
    description:
      'Raw nonce (min 16 chars) generated by the mobile SDK for this Apple auth attempt.',
    minLength: 16,
    maxLength: 128,
  })
  @IsOptional()
  @IsString()
  @MinLength(16)
  @MaxLength(128)
  raw_nonce?: string;
}

/**
 * Pick the identity token from either field name. Throws 400 when neither is
 * present (defence in depth behind the ValidateIf pair) or when both are
 * present and disagree (an ambiguous body is never silently resolved).
 */
export function resolveAppleIdentityToken(
  dto: Pick<AppleAuthDto, 'token' | 'identity_token'>,
): string {
  const a = dto.identity_token;
  const b = dto.token;
  if (a && b && a !== b) {
    throw new BadRequestException('identity_token and token must match when both are provided');
  }
  const resolved = a ?? b;
  if (!resolved) {
    throw new BadRequestException('identity_token is required');
  }
  return resolved;
}

// Mobile (#56) calls /auth/attach-invite-code; backend exposes the same
// behavior as /auth/attach-coach-code. Alias DTO so the validation pipe
// accepts the new field name without dropping it as unknown.
export class AttachInviteCodeDto {
  @ApiProperty({ example: 'GP-A1B2C3', minLength: 3, maxLength: 32 })
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  invite_code!: string;

  // Coach sharing at join (src/consent/coach-sharing-notice.ts).
  @CoachSharingNoticeProperty()
  coach_sharing_notice?: string;
}

export class SelectRoleDto {
  // Coach elevation via client input is disabled (see auth.service.selectRole).
  // We still accept the field to keep the API contract stable, but only `student`
  // is honored — a `coach` value will be rejected server-side with 403.
  @ApiProperty({ enum: ['coach', 'student'], example: 'student' })
  @IsIn(['coach', 'student'])
  role!: 'coach' | 'student';

  // Legacy: previously a fake/unused `coach_code`. Still accepted for API
  // back-compat. If supplied (and `invite_code` is not) it is treated as an
  // invite code and validated the same way — so old clients that somehow send
  // this field aren't silently broken.
  @ApiPropertyOptional({
    deprecated: true,
    description: 'Legacy alias of invite_code; prefer invite_code on new clients.',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  coach_code?: string;

  // Real invite code (e.g. GP-A1B2C3) generated by a coach. Optional — signup
  // still works without one (the user just has no coach until they redeem later).
  @ApiPropertyOptional({ example: 'GP-A1B2C3', maxLength: 32 })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  invite_code?: string;
}

// Public invite-code preview body. Length / format checks are deliberately
// loose here so the controller can return a polished structured 400 (with a
// stable `code: 'invite_code_invalid_format'`) instead of class-validator's
// raw error array. The hard 256-char ceiling is just a payload sanity bound
// to keep the body small; the user-facing format spec lives in the controller
// + /auth/signup-policy and is the single source of truth.
export class ValidateInviteCodePublicDto {
  @ApiProperty({
    description: 'Invite code to preview. Format-validated server-side.',
    example: 'GP-A1B2C3',
    maxLength: 256,
  })
  @IsString()
  @MaxLength(256)
  code!: string;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'jane@example.com', format: 'email' })
  @Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value))
  @IsEmail()
  email!: string;
}

export class BecomeCoachDto {
  // The user must confirm their password to prevent accidental/CSRF escalation.
  @ApiProperty({
    description: 'Current password — required to prevent accidental escalation.',
    minLength: 8,
  })
  @IsString()
  @MinLength(8)
  password!: string;
}

// Phase 1C: client-side signup that includes a coach invite code in the
// same request. Mobile uses this when the app is launched off a deep
// link with the coach's code already in hand. Behind the
// COACH_CODE_GATE_ENABLED flag the code is REQUIRED; otherwise the
// flow falls back to ordinary register + later attach.
export class SignupWithCodeDto {
  @ApiProperty({ example: 'jane@example.com', format: 'email' })
  @Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value))
  @IsEmail()
  email!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  password!: string;

  @ApiProperty({ example: 'Jane Doe' })
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiPropertyOptional({ example: '+15555550100' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({
    description: 'Required when COACH_CODE_GATE_ENABLED=true; otherwise optional.',
    example: 'GP-A1B2C3',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  invite_code?: string;

  @ApiPropertyOptional({ description: 'Signup attribution ref (e.g. importer-extension)' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-z0-9_-]+$/, {
    message: 'ref must be lowercase alphanumeric with dashes/underscores',
  })
  ref?: string;

  // Accepted for contract symmetry with /auth/register, but a code-based
  // signup ALWAYS creates a client: 'coach' is refused with a structured 400
  // (`intended_role_not_allowed_with_invite_code`). See auth.service.ts.
  @ApiPropertyOptional({
    enum: INTENDED_ROLES,
    default: 'client',
    description:
      "Only 'client' is accepted here — an invite-code signup always creates a client. 'coach' is refused with 400 intended_role_not_allowed_with_invite_code.",
  })
  @IsOptional()
  @IsIn(INTENDED_ROLES)
  intended_role?: IntendedRole;

  // Coach sharing at join (src/consent/coach-sharing-notice.ts).
  @CoachSharingNoticeProperty()
  coach_sharing_notice?: string;
}

// Extension token refresh: proxies Supabase refreshSession(refresh_token) and
// returns the rotated pair. The Chrome importer extension calls this when its
// short-lived Supabase access token expires. No backend-minted tokens — the
// refresh token is Supabase's and Supabase owns rotation + revocation.
export class ExtensionRefreshDto {
  @ApiProperty({ description: 'Supabase refresh token issued by /auth/extension/login' })
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  refresh_token!: string;
}

// 200 body: the rotated Supabase session the extension stores. expires_in /
// expires_at are Supabase's own numeric fields (seconds / unix-seconds) and are
// passed through verbatim (expires_at may be absent on some Supabase responses).
export class ExtensionRefreshResult {
  @ApiProperty({ description: 'Rotated Supabase access token.' })
  access_token!: string;

  @ApiProperty({ description: 'Rotated Supabase refresh token.' })
  refresh_token!: string;

  @ApiProperty({ description: 'Access-token lifetime in seconds.', example: 3600 })
  expires_in!: number;

  @ApiPropertyOptional({
    description: 'Absolute expiry as a unix timestamp (seconds).',
    example: 1_752_086_400,
  })
  expires_at?: number;
}

// First-gym bootstrap: creates the very first owner-role user on a fresh
// instance. Gated by BOOTSTRAP_SECRET env var AND a "no existing owners"
// precondition, so it cannot be used to escalate after launch.
export class BootstrapOwnerDto {
  @ApiProperty({ example: 'founder@example.com', format: 'email' })
  @IsEmail()
  email!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  password!: string;

  @ApiProperty({ example: 'Founder Name' })
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiProperty({
    description:
      'Shared secret matching BOOTSTRAP_SECRET on the server. Unset the env var after first use.',
    minLength: 16,
  })
  @IsString()
  @MinLength(16)
  bootstrap_secret!: string;
}

/** Body for POST /auth/recent-auth-token (Phase 10 re-auth hardening).
 *
 * Accepts EITHER:
 *   (a) password                       — for email/password users
 *   (b) provider_token + provider      — for OAuth-only users (Google/Apple).
 *
 * (b) exists because OAuth-only users have no password on file. Forcing them
 * to provide one would lock them out of account deletion entirely (GDPR /
 * compliance regression — see PR #167 audit).
 *
 * The DTO does not enforce "exactly one" — the service rejects the case
 * where neither is provided with a structured 400. This keeps the DTO
 * forward-compatible with future re-auth methods (e.g. WebAuthn / passkeys).
 */
export class IssueRecentAuthTokenDto {
  @ApiPropertyOptional({
    description:
      "The user's current password — verified against Supabase before the token is issued. Required for email/password users.",
    minLength: 1,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  password?: string;

  @ApiPropertyOptional({
    description:
      'A fresh provider-issued identity token used by OAuth-only users to prove recent auth. The token must have been issued within RECENT_AUTH_TTL_MS (default 5 minutes). ' +
      'For provider=google: requires a fresh Google ID token issued to the configured GOOGLE_CLIENT_ID(S) audience — NOT a Google OAuth access token, NOT a Supabase session JWT. ' +
      'For provider=apple: requires a fresh Apple identity token issued by Sign in with Apple. ' +
      'Supabase access tokens and Google OAuth access tokens are explicitly rejected: the verifier pins issuer + audience against the provider JWKS, so only a real provider-issued ID/identity token will pass.',
    minLength: 10,
  })
  @IsOptional()
  @IsString()
  @MinLength(10)
  provider_token?: string;

  @ApiPropertyOptional({
    description: 'Provider for provider_token. Required when provider_token is provided.',
    enum: ['google', 'apple', 'google_session'],
  })
  @IsOptional()
  // google_session: the access token of a Supabase session created by a
  // Google OAuth sign-in moments ago (mobile has no Google client id).
  @IsIn(['google', 'apple', 'google_session'])
  provider?: 'google' | 'apple' | 'google_session';
}
