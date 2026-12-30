import { CommunityController } from '../../src/community/community.controller';
import type { CommunityService } from '../../src/community/community.service';

/**
 * GET /community/leaderboard (legacy). No version of the app reads it, so it answers an empty list in the shape it had
 * (LEADERBOARD-PRIVATE-BE); the board is GET /me/leaderboard. Its door is pinned by entitlement-guards-mounted.spec.ts,
 * its answer through the real route by rls/leaderboard-chosen-name.live.spec.ts.
 */
describe('legacy GET /community/leaderboard', () => {
  it('answers an empty list and reads nothing', () => {
    const service = new Proxy({} as CommunityService, {
      get: (_t, name) => {
        throw new Error(`asked the service for ${String(name)}`);
      },
    });
    expect(new CommunityController(service).getLeaderboard()).toEqual([]);
  });
});
