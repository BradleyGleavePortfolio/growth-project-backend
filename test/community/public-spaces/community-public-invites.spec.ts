/**
 * COMMUNITY-PUBLIC-SPACES-BE (203-D62, #203-E124): a public space takes people in by link. The route contract,
 * read from Nest metadata, so a later edit that drops a guard, a role, a throttle or the age gate turns red:
 *  - the coach's two routes (mint or read the link, reset it) take a coach or the platform owner only;
 *  - the join route takes a signed-in client (role student): JwtAuthGuard's AGEGATE16 refuses one who has not
 *    confirmed 16 or older (owner #C6S2-PUBLIC-WHO op 1, "16+, as sign-up already requires"), because the route
 *    never opts out with @AllowBeforeAgeConfirmed;
 *  - all three sit behind the community switch (CommunityFeatureFlagGuard) and a per-person throttle;
 *  - a token has one shape (22 characters, base64url of 16 random bytes), and a malformed one never reaches the
 *    database.
 * The behavior (reset stops the old link, no token reaches a space that is not public, nothing of a private
 * space or a member is shown) is proved live in test/rls/community-public-invites-rls.spec.ts.
 */
import 'reflect-metadata';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ALLOW_BEFORE_AGE_CONFIRMED_KEY } from '../../../src/auth/client-age';
import { ROLES_KEY } from '../../../src/common/decorators/roles.decorator';
import {
  CommunityFeatureFlagGuard,
  COMMUNITY_ALWAYS_REACHABLE,
} from '../../../src/community/community-feature-flag.guard';
import { THROTTLER_ROUTE_LIMITS } from '../../../src/throttler/throttler.config';
import { CommunityPublicInvitesController } from '../../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicSpacesModule } from '../../../src/community/public-spaces/community-public-spaces.module';
import { CommunityModule } from '../../../src/community/community.module';
import {
  INVITE_TOKEN_REGEX,
  mintInviteToken,
} from '../../../src/community/public-spaces/community-public-invites.service';

type Handler = (...args: never[]) => unknown;
const proto = CommunityPublicInvitesController.prototype as unknown as Record<string, Handler>;
const ROUTES = [
  {
    method: 'link',
    verb: RequestMethod.POST,
    path: 'cohorts/:cohortId/invite-link',
    roles: ['coach', 'owner'],
    limit: 'COMMUNITY_READS_PER_MIN',
  },
  {
    method: 'reset',
    verb: RequestMethod.POST,
    path: 'cohorts/:cohortId/invite-link/reset',
    roles: ['coach', 'owner'],
    limit: 'COMMUNITY_POSTS_PER_MIN',
  },
  {
    method: 'join',
    verb: RequestMethod.POST,
    path: 'spaces/:token/join',
    roles: ['student'],
    limit: 'COMMUNITY_POSTS_PER_MIN',
  },
] as const;

describe('COMMUNITY-PUBLIC-SPACES-BE: the link routes', () => {
  it('the controller lives under /community and the module is registered in CommunityModule', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CommunityPublicInvitesController)).toBe('community');
    expect(Reflect.getMetadata('imports', CommunityModule)).toContain(CommunityPublicSpacesModule);
    expect(Reflect.getMetadata('controllers', CommunityPublicSpacesModule)).toContain(
      CommunityPublicInvitesController,
    );
  });

  it.each(ROUTES)(
    '$method: $path, roles $roles, guards in order, throttled, behind the community switch',
    (r) => {
      const handler = proto[r.method];
      expect(typeof handler).toBe('function');
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(r.path);
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(r.verb);
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(r.roles);
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtAuthGuard,
        RolesGuard,
        CommunityFeatureFlagGuard,
      ]);
      expect(Reflect.getMetadata(COMMUNITY_ALWAYS_REACHABLE, handler)).toBeUndefined();
      expect({
        limit: Reflect.getMetadata('THROTTLER:LIMITdefault', handler),
        ttl: Reflect.getMetadata('THROTTLER:TTLdefault', handler),
      }).toEqual({ limit: THROTTLER_ROUTE_LIMITS[r.limit], ttl: 60_000 });
    },
  );

  it('no route opts out of the 16-or-older gate (AGEGATE16, owner #C6S2-PUBLIC-WHO op 1)', () => {
    for (const r of ROUTES) {
      expect(Reflect.getMetadata(ALLOW_BEFORE_AGE_CONFIRMED_KEY, proto[r.method])).toBeUndefined();
    }
    expect(
      Reflect.getMetadata(ALLOW_BEFORE_AGE_CONFIRMED_KEY, CommunityPublicInvitesController),
    ).toBeUndefined();
  });

  it('a token is 22 base64url characters from 16 random bytes; each mint is new', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const t = mintInviteToken();
      expect(t).toMatch(INVITE_TOKEN_REGEX);
      seen.add(t);
    }
    expect(seen.size).toBe(200);
    for (const bad of [
      '',
      'short',
      'A'.repeat(21),
      'A'.repeat(23),
      `${'A'.repeat(21)}=`,
      `${'A'.repeat(21)}/`,
      `${'A'.repeat(21)} `,
    ]) {
      expect(bad).not.toMatch(INVITE_TOKEN_REGEX);
    }
  });
});
